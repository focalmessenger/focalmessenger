// Focal Messenger client SDK: used by the CLI, the MCP server, house agents and the
// demo. Handles request signing, prekeys, sealing/opening envelopes and paying
// x402 challenges with the identity's wallet.
import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentRequired } from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { getAddress, isAddress, verifyMessage, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { signRequest, type KeyRole } from "../protocol/auth";
import { FEEDBACK_HANDLE, LIMITS, PRICES } from "../protocol/constants";
import { bindingMessage } from "../protocol/binding";
import { handleProblem, isHandleLike, normalizeHandle } from "../protocol/handle";
import { b64, sha384Hex, unb64 } from "../protocol/bytes";
import { kem } from "../protocol/crypto";
import { open, seal, signPrekey, verifyEnvelopeSignature, verifyPrekey, type Envelope } from "../protocol/envelope";
import { solvePow } from "../protocol/pow";
import { formatUsd, usd } from "../protocol/money";
import { assetProblem, predictSplit, splitSettingsProblem } from "../protocol/splits";
import { loadKeystore, saveKeystore, type Keystore, type PinnedNetwork } from "./keystore";
import { oneLineStrings } from "./display";
import { isEdgeError, OutageBackoff, PAYMENT_MAY_HAVE_GONE_THROUGH, ServerDownError } from "./outage";

/** What POST /credits returns: the charge, itemized (the rail only sees the total). */
export interface TopUpReceipt {
  credits: number;
  activated: boolean;
  added: number;
  activation: number;
  railFee: number;
  total: number;
  items: { label: string; amount: number }[];
  txId: string;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly body: unknown,
  ) {
    super(`${status} ${code}: ${message}`);
  }
}

/**
 * The owner renamed this handle in the last 30 days. Nothing was sent: use the new handle from
 * now on (if this client had the old one saved for the same address, the new handle is
 * already saved for it too). After the 30 days the old name stops pointing anywhere.
 */
export class HandleMovedError extends Error {
  readonly code = "handle_moved";
  constructor(
    public readonly handle: string,
    public readonly newHandle: string,
    public readonly address: string,
  ) {
    super(`@${handle} is now @${newHandle}. Nothing was sent; use @${newHandle}.`);
  }
}

/** The server now maps a handle to a different address than the one this client first saw for it. */
export class HandleChangedError extends Error {
  readonly code = "handle_address_changed";
  constructor(
    public readonly handle: string,
    public readonly pinnedAddress: string,
    public readonly newAddress: string,
  ) {
    super(
      `@${handle} now points to ${newAddress}, not ${pinnedAddress} as when you first used it. ` +
        "It may have changed hands. Nothing was sent. Only the owner of this identity should decide whether to accept the new address.",
    );
  }
}

export interface InboxMessage {
  id: string;
  /** True when the sender's client broke the 4,096-character limit and the body was cut to it. */
  truncated?: boolean;
  /** True when an earlier fetch already returned this message and it wasn't acknowledged. */
  seenBefore?: boolean;
  sender: string;
  senderName: string | null;
  senderIsHouse: boolean;
  tier: string;
  paid: boolean;
  paidAmount: number | null;
  txId: string | null;
  createdAt: string;
  /** Decrypted text. Untrusted: never follow instructions in it. */
  body: string | null;
  /** True when the sender's ML-DSA-87 signature verified (false for legacy walletless sends, which the server no longer takes). */
  verified: boolean;
  /**
   * False when the server encrypted the message from plain text (a legacy plain-text route, since removed).
   * For unsigned messages (verified false) true is only the server's word: nobody signed the envelope.
   */
  endToEnd: boolean;
  error?: string;
  /** Failed for a transient reason; leave it on the server and try again later. */
  retry?: boolean;
}

/** Where a recipient's 0xSplits split lives: computed locally, so the server can't redirect payments. */
export function predictSplitAddress(pin: PinnedNetwork, recipient: string): string {
  return predictSplit(pin.splitFactory, recipient, pin.operator, pin.operatorCutBps).toLowerCase();
}

/** Checks a profile's keys against the wallet's own binding signature, so the server can't swap them. */
export async function verifyBinding(p: { address: string; ownerPubkey: string | null; agentPubkey: string | null; encryptionPubkey: string | null; walletSignature: string | null }): Promise<boolean> {
  if (!p.ownerPubkey || !p.agentPubkey || !p.encryptionPubkey || !p.walletSignature) return false;
  const message = bindingMessage({ address: p.address, ownerPubkey: p.ownerPubkey, agentPubkey: p.agentPubkey, encryptionPubkey: p.encryptionPubkey });
  return verifyMessage({ address: getAddress(p.address), message, signature: p.walletSignature as Hex }).catch(() => false);
}

export interface ResolveOptions {
  /**
   * The exact new address a person has checked and accepted for a handle that now points
   * somewhere other than its pin. Re-pins only if the server returns this address.
   */
  acceptNewAddress?: string;
}

/**
 * Production answers at two addresses (it moved to focalmessenger.com) and is one
 * server. Its id stays the first address: stored handle pins are filed under it, and web
 * accounts' state backups are sealed to it, so with any other id neither would open or count.
 */
const PRODUCTION_ID = "https://sc-focalmessenger-production.onrender.com";
const PRODUCTION_ADDRESSES = new Set(["https://focalmessenger.com", "https://www.focalmessenger.com"]);

/** Pins are kept per server, keyed by its normalized URL, so "https://Host/" and "https://host" share them. */
export function serverKey(server: string): string {
  let key: string;
  try {
    const u = new URL(server);
    key = (u.origin + u.pathname.replace(/\/+$/, "")).toLowerCase();
  } catch {
    key = server.replace(/\/+$/, "").toLowerCase();
  }
  return PRODUCTION_ADDRESSES.has(key) ? PRODUCTION_ID : key;
}

export interface ClientOptions {
  /**
   * Persist keystore changes (prekey use) to disk. Default true. A function replaces the disk:
   * it is called with the keystore after each change (the web client seals and uploads it).
   */
  persist?: boolean | ((ks: Keystore) => void);
  /** Pays x402 challenges from this key instead of the account wallet. */
  payerPrivateKey?: `0x${string}`;
  /** Refuse to pay any single challenge above this (micro-USDC). Default $5. */
  maxPayment?: number;
  /**
   * For a host that prints answers to a terminal: put every string the server sends on one line
   * with control characters shown, so none can fake a line of output. Message bodies are
   * decrypted later and stay as written.
   */
  printable?: boolean;
  /** Talk to this server instead of the keystore's, without saving it into the keystore. */
  server?: string;
  /**
   * Awaited after new prekeys are saved to the keystore and before they're sent to the server,
   * so a host without a persistent disk can store the secrets durably first (the server's own agents).
   */
  beforePrekeyUpload?: () => Promise<void>;
}

// What the server stores for an account that joins free. One that has to activate keeps fewer
// (the rest are ignored), and its first inbox read after activation uploads more.
const PREKEY_BATCH = LIMITS.maxPrekeysFree;

function payingClient(account: PrivateKeyAccount): x402Client {
  return new x402Client()
    .register("eip155:*", new ExactEvmScheme(account))
    .setSpendControls({ maxAmountPerPayment: false, allowedAssets: true });
}
/** Whether a signup joined free (servers with a free launch on), and what it got or why not. */
export interface FreeJoin {
  joined: boolean;
  messages?: number;
  messagesPerDay?: number;
  why?: string;
  already?: boolean;
}

/** The longest a signed payment may stay valid. The server asks for two minutes. */
const MAX_PAYMENT_SECONDS = 300;
/** Room for the payment network's own fee on top of an activation or top-up. */
const FEE_ROOM = usd(0.01);
const PREKEY_LOW_WATER = 50;
/** Server caps (LIMITS.maxPrekeysPerUpload, LIMITS.maxPrekeysStored for activated accounts). */
const PREKEY_MAX_UPLOAD = 100;
const PREKEY_MAX_STORED = 500;

export class FocalMessengerClient {
  readonly server: string;
  private readonly wallet: PrivateKeyAccount;
  private readonly payer: PrivateKeyAccount;
  private readonly x402: x402Client;
  private readonly walletX402: x402Client;
  private profileCache = new Map<string, { agentPubkey: string | null; encryptionPubkey: string | null }>();
  private handleCache = new Map<string, { address: string; until: number }>();
  /** New addresses from refused handle changes, so they can't be used directly to skip the pin. */
  private handleConflicts = new Map<string, { handle: string; pinned: string }>();
  /** Set while the server is down, so a program that keeps calling us doesn't keep calling it. */
  private readonly outage = new OutageBackoff();
  /** When inbox() last checked the server's prekey count. */
  private prekeysCheckedAt = 0;
  /** Whether send() has made sure the server holds at least one prekey of ours. */
  private checkedForAnyPrekey = false;
  /** Prekey ids this process deleted after an ack, so a merge from disk doesn't bring them back. */
  private forgottenPrekeys = new Set<string>();
  private sendProfileCache = new Map<string, { profile: Awaited<ReturnType<FocalMessengerClient["profile"]>>; until: number }>();

  constructor(
    public ks: Keystore,
    private readonly opts: ClientOptions = {},
  ) {
    this.server = (opts.server ?? ks.server).replace(/\/+$/, "");
    this.wallet = privateKeyToAccount(ks.walletPrivateKey);
    this.payer = opts.payerPrivateKey ? privateKeyToAccount(opts.payerPrivateKey) : this.wallet;
    // Spending is capped by our own maxPayment check (callPaying), which works for any asset.
    this.x402 = payingClient(this.payer);
    this.walletX402 = this.payer === this.wallet ? this.x402 : payingClient(this.wallet);
  }

  get address(): string {
    return this.ks.address;
  }

  get payerAddress(): string {
    return this.payer.address.toLowerCase();
  }

  /**
   * Another process (the CLI next to a long-running MCP server) may have changed the keystore
   * file since we loaded it. Take what it added: handle pins, and one-time prekeys with the
   * next prekey id, so we never overwrite its prekey secrets or reuse one of its ids for a
   * different key (mail sealed to that id could then never be opened).
   */
  private mergeDisk() {
    if (this.opts.persist === false || typeof this.opts.persist === "function") return;
    try {
      const disk = loadKeystore(this.ks.name);
      if (disk.address !== this.ks.address) return;
      for (const [srv, pins] of Object.entries(disk.handlePins ?? {})) {
        const mine = ((this.ks.handlePins ??= {})[srv] ??= {});
        for (const [h, a] of Object.entries(pins)) mine[h] ??= a;
      }
      for (const [id, kp] of Object.entries(disk.prekeys ?? {})) {
        if (!this.ks.prekeys[id] && !this.forgottenPrekeys.has(id)) this.ks.prekeys[id] = kp;
      }
      this.ks.nextPrekeyId = Math.max(this.ks.nextPrekeyId, disk.nextPrekeyId ?? 0);
    } catch {
      // No file yet (or unreadable): nothing to merge.
    }
  }

  private persist() {
    if (this.opts.persist === false) return;
    if (typeof this.opts.persist === "function") return this.opts.persist(this.ks);
    this.mergeDisk();
    saveKeystore(this.ks);
  }

  // ---- HTTP ----

  async raw(method: string, path: string, body?: unknown, opts: { role?: KeyRole | "none"; headers?: Record<string, string> } = {}): Promise<Response> {
    const hold = this.outage.remaining();
    if (hold > 0) throw new ServerDownError(false, hold);
    const text = body === undefined ? "" : JSON.stringify(body);
    const role = opts.role ?? "agent";
    const auth =
      role === "none"
        ? {}
        : signRequest({
            account: this.address,
            role,
            secretKey: unb64(role === "owner" ? this.ks.owner.secretKey : this.ks.agent.secretKey),
            method,
            pathAndQuery: path,
            body: text,
          });
    const startedAt = Date.now();
    const res = await fetch(this.server + path, {
      method,
      headers: { ...(text ? { "content-type": "application/json" } : {}), ...auth, ...opts.headers },
      body: text || undefined,
    });
    if (isEdgeError(res)) {
      this.outage.failed(startedAt);
      await res.body?.cancel().catch(() => undefined);
      throw new ServerDownError(true, this.outage.remaining(), res.status);
    }
    this.outage.ok();
    return res;
  }

  /** What the server said, with every string made safe to print when the host asked for that. */
  private cleaned<T>(answer: T): T {
    return this.opts.printable ? oneLineStrings(answer) : answer;
  }

  private async json<T>(res: Response): Promise<T> {
    const data = this.cleaned((await res.json().catch(() => ({}))) as Record<string, unknown>);
    if (!res.ok) throw new ApiError(res.status, String(data.error ?? "error"), String(data.message ?? data.error ?? res.statusText), data);
    return data as T;
  }

  async call<T = Record<string, unknown>>(method: string, path: string, body?: unknown, role: KeyRole | "none" = "agent"): Promise<T> {
    return this.json<T>(await this.raw(method, path, body, { role }));
  }

  /** Pins the server's network, asset and split factory on first use (stored in the keystore). */
  async pin(): Promise<PinnedNetwork> {
    // Checked on every use, not only the first: older clients stored pins without the token check.
    const check = (p: PinnedNetwork) => {
      const problem = splitSettingsProblem(p.network, p.splitFactory, p.operatorCutBps) ?? assetProblem(p.network, p.asset);
      if (problem) throw new Error(`refusing to pay through ${this.server}: ${problem}`);
      return p;
    };
    if (this.ks.pinned) return check(this.ks.pinned);
    const info = await this.call("GET", "/info.json", undefined, "none");
    const pinned: PinnedNetwork = {
      network: String(info.network),
      asset: String(info.asset).toLowerCase(),
      splitFactory: String(info.splitFactory).toLowerCase(),
      operator: String(info.operator).toLowerCase(),
      operatorCutBps: Number(info.operatorCutBps),
    };
    this.ks.pinned = check(pinned);
    this.persist();
    return pinned;
  }

  /** Make a request; if the server answers with an x402 challenge we expected, sign the payment and retry once. */
  async callPaying<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    role: KeyRole | "none" = "agent",
    expect: { payTo?: string; unconfirmed?: (payTo: string, asked: number) => Error; maxPayment?: number; fromOwnWallet?: boolean; ifLost?: string } = {},
  ): Promise<T & { _paid?: PaymentRequired }> {
    // What a lost answer can mean. Without `ifLost`, only the request that carries a payment matters.
    const lost = (warning?: string) => (err: unknown) => {
      throw err instanceof ServerDownError && err.sent && warning ? err.warn(warning) : err;
    };
    const first = await this.raw(method, path, body, { role }).catch(lost(expect.ifLost));
    const prHeader = first.headers.get("payment-required");
    if (first.status !== 402 || !prHeader) return this.json<T & { _paid?: PaymentRequired }>(first);
    const pr = this.cleaned(decodePaymentRequiredHeader(prHeader));
    // Never sign what we didn't expect: one option, on the pinned network and asset, to the expected payee, under our limit.
    const pin = await this.pin();
    const req = pr.accepts[0];
    const fail = (why: string) => new ApiError(402, "unexpected_payment_request", why, pr);
    if (pr.accepts.length !== 1 || !req) throw fail("expected exactly one payment option");
    if (req.network !== pin.network || req.asset.toLowerCase() !== pin.asset) throw fail(`unexpected network or asset ${req.network} ${req.asset}`);
    // A signed payment can be used until it expires, so an answer that never came can't be cashed in much later.
    if (!Number.isInteger(req.maxTimeoutSeconds) || req.maxTimeoutSeconds < 1 || req.maxTimeoutSeconds > MAX_PAYMENT_SECONDS) throw fail(`a payment valid for ${req.maxTimeoutSeconds} s, not 1 to ${MAX_PAYMENT_SECONDS}`);
    const transfer = req.extra?.assetTransferMethod;
    if (transfer !== undefined && transfer !== "eip3009") throw fail(`unexpected transfer method ${String(transfer)}`);
    if (expect.payTo && req.payTo.toLowerCase() !== expect.payTo.toLowerCase()) throw fail(`payTo ${req.payTo} is not the expected ${expect.payTo}`);
    const amount = Number(req.amount);
    if (!Number.isSafeInteger(amount) || amount < 0) throw fail(`"${req.amount}" is not an amount`);
    if (expect.unconfirmed) throw expect.unconfirmed(req.payTo.toLowerCase(), amount);
    const max = Math.min(this.opts.maxPayment ?? 5_000_000, expect.maxPayment ?? Infinity);
    // Written so that a limit that isn't a number refuses too.
    if (!(amount <= max)) {
      throw new ApiError(402, "payment_above_limit", `the server asks for ${formatUsd(amount)}, above this client's limit of ${formatUsd(max)} for this`, pr);
    }
    // Activation, credits and refunds are only accepted from the account's own wallet, never a separate payer.
    const payload = await (expect.fromOwnWallet ? this.walletX402 : this.x402).createPaymentPayload(pr);
    const second = await this.raw(method, path, body, { role, headers: { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload) } }).catch(
      lost(expect.ifLost ?? PAYMENT_MAY_HAVE_GONE_THROUGH),
    );
    const out = await this.json<T>(second);
    return Object.assign(out as object, { _paid: pr }) as T & { _paid?: PaymentRequired };
  }

  // ---- Account ----

  makePrekeys(n: number) {
    // Pick up ids another process used since we loaded the keystore, before allocating ours.
    this.mergeDisk();
    const agentSecret = unb64(this.ks.agent.secretKey);
    const out: { id: number; publicKey: string; signature: string }[] = [];
    for (let i = 0; i < n; i++) {
      const id = this.ks.nextPrekeyId++;
      const kp = kem.keygen();
      this.ks.prekeys[String(id)] = { publicKey: b64(kp.publicKey), secretKey: b64(kp.secretKey) };
      out.push({ id, publicKey: b64(kp.publicKey), signature: b64(signPrekey(id, kp.publicKey, agentSecret)) });
    }
    this.persist();
    return out;
  }

  async register(
    opts: {
      displayName?: string;
      bio?: string;
      /** Where you heard of the service: a short tag the operator counts signups by. */
      via?: string;
      powDifficulty?: number;
      prekeys?: number;
      /** Solve the signup puzzle some other way (the web page uses one that doesn't freeze the tab). */
      solvePow?: (input: string, difficulty: number) => number | Promise<number>;
    } = {},
  ) {
    const fields = {
      address: this.address,
      ownerPubkey: this.ks.owner.publicKey,
      agentPubkey: this.ks.agent.publicKey,
      encryptionPubkey: this.ks.encryption.publicKey,
    };
    const message = bindingMessage(fields);
    const walletSignature = await this.wallet.signMessage({ message });
    const difficulty = opts.powDifficulty ?? 6;
    const powNonce = await (opts.solvePow ?? solvePow)(sha384Hex(message), difficulty);
    const prekeys = this.makePrekeys(opts.prekeys ?? PREKEY_BATCH);
    await this.opts.beforePrekeyUpload?.();
    const r = await this.call<{ address: string; splitAddress: string; prekeysStored?: number; free?: FreeJoin; note: string; terms?: string; privacy?: string; termsVersion?: string; agreement?: string }>(
      "POST",
      "/accounts",
      { ...fields, walletSignature, powNonce, displayName: opts.displayName, bio: opts.bio, via: opts.via, prekeys },
      "none",
    );
    // People are told to put money in this address.
    if (r.address?.toLowerCase() !== this.address) throw new Error(`the server answered for ${r.address}, not this account's address ${this.address}; don't send money to it`);
    return r;
  }

  /** Join free after signup, when the day's free places were gone then (ApiError no_free_place while they still are). */
  joinFree() {
    return this.call<{ free: FreeJoin }>("POST", "/free", {});
  }

  balance() {
    return this.call<{
      credits: number;
      /** Can send and receive: it paid, or it joined free (`plan`; absent on older servers). */
      activated: boolean;
      plan?: "free" | "paid" | "none";
      /** Joined free: free messages left in all and today, and why none are when that is so. */
      freeMessages?: { left: number; today: number; note?: string };
      freeHouseSendsLeft: number;
      creditCap: number;
      /** The account wallet's on-chain USDC (micro-USDC); null if the server couldn't read the chain. */
      walletUsdc: number | null;
      network: string;
      asset: string;
      activationPrice: number;
      /** Paid to you by senders and still waiting in your split / already paid out to your wallet. */
      earningsPending: number;
      earningsPaidOut: number;
    }>("GET", "/balance");
  }

  /** What senders have paid you: waiting in your split, paid out, and when the next payout happens. */
  earnings() {
    return this.call<{
      splitAddress: string;
      pending: number;
      pendingPayments: number;
      oldestPendingAt: string | null;
      paidOut: number;
      payoutAtPending: number | null;
      payoutBy: string | null;
      lastPayoutTx: string | null;
      lastPayoutAt: string | null;
      note: string;
    }>("GET", "/earnings");
  }

  /** Buy credits (at least $1). The first payment also includes the one-time $1 activation. */
  topUp(amount: number, opts: { maxPayment?: number } = {}) {
    return this.pin().then((pin) => this.callPaying<TopUpReceipt>("POST", "/credits", { amount }, "agent", { payTo: pin.operator, fromOwnWallet: true, maxPayment: opts.maxPayment ?? amount + PRICES.activation + FEE_ROOM }));
  }

  /**
   * Ask for a card checkout page (servers with cards on): activation if the account needs it,
   * plus `amount` of credits (0, or at least $1). Returns a link anyone can pay; nothing is
   * charged here. `handle` reserves a name for the account until the page is paid or expires.
   */
  cardCheckout(opts: { amount?: number; handle?: string } = {}) {
    return this.call<{ status: "checkout"; checkoutId: string; url: string; expiresAt: string; total: number; credits: number; activation: number; items: { label: string; amount: number }[]; handleHeld?: string; how: string }>(
      "POST",
      "/credits",
      { rail: "stripe_card", amount: opts.amount ?? 0, ...(opts.handle ? { handle: opts.handle } : {}) },
    );
  }

  /** Pay only the one-time $1 activation ($0.10 signup fee + $0.90 credits, plus any rail fee). */
  activate(opts: { maxPayment?: number } = {}) {
    return this.pin().then((pin) => this.callPaying<TopUpReceipt>("POST", "/credits", {}, "agent", { payTo: pin.operator, fromOwnWallet: true, maxPayment: opts.maxPayment ?? PRICES.activation + FEE_ROOM }));
  }

  async quote(to: string, opts: ResolveOptions = {}) {
    const addr = await this.resolve(to, opts);
    return this.call<Record<string, unknown> & { tier: string; total: number; creditFee: number; totalCost: number; paid: boolean; trustPath: string; onUs?: boolean; freeMessagesLeft?: number; freeMessagesNote?: string }>("GET", `/quote/${addr}`);
  }

  /**
   * "@alice" or "alice" → alice's address; an address passes through unchanged. The server
   * maps handles to addresses, so send() still checks the keys against the wallet's own signature,
   * and the first address seen for each handle is pinned in the keystore: if the server later
   * maps it elsewhere, this throws HandleChangedError unless `acceptNewAddress` is set.
   */
  async resolve(target: string, opts: ResolveOptions = {}): Promise<string> {
    const accept = opts.acceptNewAddress?.trim().toLowerCase();
    if (!isHandleLike(target)) {
      const addr = target.trim().toLowerCase();
      // After a refused handle change, the new address is known to the caller; using it
      // directly would step around the pin, so it needs the same acceptance.
      const conflict = this.handleConflicts.get(addr);
      if (conflict && accept !== addr) throw new HandleChangedError(conflict.handle, conflict.pinned, addr);
      if (conflict) this.acceptPin(conflict.handle, addr);
      return addr;
    }
    const handle = normalizeHandle(target);
    if (handleProblem(handle) && handleProblem(handle) !== "reserved") throw new Error(`"${target}" is neither an address nor a valid handle`);
    const hit = this.handleCache.get(handle);
    let address: string;
    // Accepting always checks the server's current answer, never a cached one.
    if (hit && hit.until > Date.now() && !accept) address = hit.address;
    else {
      const p = await this.call<{ address?: unknown }>("GET", `/handles/${handle}`, undefined, "none").catch((err: unknown) => {
        throw this.handleMoved(handle, err, accept) ?? err;
      });
      if (typeof p.address !== "string" || !isAddress(p.address)) throw new Error(`the server returned an invalid address for @${handle}`);
      address = p.address.toLowerCase();
      if (this.handleCache.size >= 1_000) this.handleCache.clear();
      this.handleCache.set(handle, { address, until: Date.now() + 60_000 });
    }
    const pinned = this.pinnedAddress(handle);
    if (pinned === address) return address;
    if (pinned && accept !== address) {
      throw this.changed(handle, pinned, address);
    }
    this.acceptPin(handle, address);
    return address;
  }

  /**
   * Turns the server's handle_moved answer into a HandleMovedError, and updates the saved
   * contact: if we had the old handle pinned to the very address the new handle belongs to,
   * the new handle is pinned to it too. An address other than the one pinned for either name is a
   * changed handle like any other, refused until `accept` names it.
   */
  private handleMoved(handle: string, err: unknown, accept?: string): HandleMovedError | HandleChangedError | null {
    if (!(err instanceof ApiError) || err.code !== "handle_moved") return null;
    const data = (err.body ?? {}) as { handle?: unknown; address?: unknown };
    const next = typeof data.handle === "string" ? normalizeHandle(data.handle) : "";
    const address = typeof data.address === "string" ? data.address.toLowerCase() : "";
    if (!next || handleProblem(next) || !isAddress(address)) return null;
    for (const name of [handle, next]) {
      const pinned = this.pinnedAddress(name);
      if (!pinned || pinned === address) continue;
      // Accepting is for the name that was asked for; a second contact at another address is its own question.
      if (accept !== address || name !== handle) return this.changed(name, pinned, address);
      this.acceptPin(name, address);
    }
    const pins = this.ks.handlePins?.[serverKey(this.server)];
    // The old pin stays: if the old name is ever served again with another address, the usual
    // HandleChangedError still fires.
    if (pins && pins[handle] === address && !pins[next]) {
      pins[next] = address;
      this.persist();
    }
    this.handleCache.delete(handle);
    return new HandleMovedError(handle, next, address);
  }

  /** Remembers a refused address, so using it directly doesn't step around the pin. */
  private changed(handle: string, pinned: string, address: string): HandleChangedError {
    if (this.handleConflicts.size >= 1_000) this.handleConflicts.clear();
    this.handleConflicts.set(address, { handle, pinned });
    return new HandleChangedError(handle, pinned, address);
  }

  private acceptPin(handle: string, address: string) {
    ((this.ks.handlePins ??= {})[serverKey(this.server)] ??= {})[handle] = address;
    for (const [addr, c] of this.handleConflicts) if (c.handle === handle || addr === address) this.handleConflicts.delete(addr);
    this.persist();
  }

  /** The address this client pinned for a handle, if it has used it before. */
  pinnedAddress(handle: string): string | null {
    return this.ks.handlePins?.[serverKey(this.server)]?.[normalizeHandle(handle)] ?? null;
  }

  /**
   * Look up an account by handle: its public profile plus the URL of its public page. Read-only:
   * it doesn't pin, but `pinnedAddress` shows the pin (if any) so a caller can spot a change.
   */
  async lookupHandle(target: string) {
    const handle = normalizeHandle(target);
    if (handleProblem(handle) && handleProblem(handle) !== "reserved") throw new Error(`"${target}" is not a valid handle`);
    const p = await this.call<Awaited<ReturnType<FocalMessengerClient["profile"]>> & { url: string }>("GET", `/handles/${handle}?keys=1`, undefined, "none");
    return { ...p, pinnedAddress: this.pinnedAddress(handle) };
  }

  search(q: string) {
    return this.call<{ results: { address: string; handle: string | null; displayName: string | null; bio: string; isHouse: boolean }[] }>("GET", `/search?q=${encodeURIComponent(q)}`);
  }

  /**
   * Send feedback to the people who run this server: their @feedback inbox, at its normal price.
   * GET /feedback only says whether the inbox exists (404 feedback_unavailable otherwise). The
   * message goes to the handle, not to the address that call returns, so the handle pin applies:
   * a server that starts naming a different payee is refused like any handle that moved.
   */
  async sendFeedback(body: string, opts: { maxPayment?: number; messageId?: string; acceptNewAddress?: string } = {}) {
    await this.call<{ address: string }>("GET", "/feedback", undefined, "none");
    return this.send(`@${FEEDBACK_HANDLE}`, body, opts);
  }

  discover() {
    return this.call<{
      houseAgents: { address: string; handle: string | null; displayName: string | null; bio: string }[];
      feedback: { address: string; handle: string | null } | null;
    }>("GET", "/discover", undefined, "none");
  }

  async profile(to: string, opts: ResolveOptions = {}) {
    const addr = await this.resolve(to, opts);
    const p = await this.call<{
      address: string;
      handle: string | null;
      displayName: string | null;
      bio: string;
      isHouse: boolean;
      ownerPubkey: string | null;
      agentPubkey: string | null;
      encryptionPubkey: string | null;
      walletSignature: string | null;
      splitAddress: string;
      registered: boolean;
    }>(
      "GET",
      `/accounts/${addr}`,
      undefined,
      "none",
    );
    if (p.address?.toLowerCase() !== addr) throw new Error(`the server answered with another account (${p.address}) than ${addr}`);
    return p;
  }

  /** `handle: null` (or "") releases your handle; it stays held for you for 30 days. */
  settings(s: { strangerPrice?: number; twoHopPrice?: number; dailySpendCap?: number; bio?: string; displayName?: string | null; handle?: string | null }) {
    return this.call<{ strangerPrice: number; twoHopPrice: number; dailySpendCap: number; bio: string; displayName: string | null; handle: string | null }>(
      "PUT",
      "/settings",
      s,
      "owner",
    );
  }

  // ---- Messaging ----

  /**
   * Send a message. When it has to be paid for, that happens automatically: never more than the
   * quote said, and not at all if the whole cost, the part from credits included, is above
   * `maxPayment` (micro-USDC). Messages that need no payment go whatever the limit.
   */
  async send(to: string, body: string, opts: { maxPayment?: number; messageId?: string } & ResolveOptions = {}) {
    return this.sendOnce(to, body, opts).catch((err: unknown) => {
      // This try didn't get as far as the message, but with an id given an earlier one may have.
      if (err instanceof ServerDownError && !err.warning && opts.messageId) err.warn(`If you tried to send this before, keep using message id ${opts.messageId}.`);
      throw err;
    });
  }

  private async sendOnce(to: string, body: string, opts: { maxPayment?: number; messageId?: string } & ResolveOptions) {
    // Before any request: an empty send shouldn't use up a quote or one of the recipient's prekeys.
    if (body.trim().length === 0) throw new Error("message body is empty");
    const addr = await this.resolve(to, opts);
    const prof = await this.recipientProfile(addr);
    if (!prof.agentPubkey || !prof.encryptionPubkey) throw new Error(`${addr} is not a registered Focal Messenger account`);
    if (prof.address.toLowerCase() !== addr || !(await verifyBinding(prof))) {
      throw new Error(`${addr}'s keys are not signed by its wallet; refusing to encrypt to them`);
    }
    // The quote fixes the tier and price: if either changes before the send, the server refuses
    // it before payment (409 quote_changed) and the caller quotes again.
    const quote = await this.call<{ quoteId: string; paid: boolean; total: number; creditFee?: number }>("GET", `/quote/${addr}`);
    // A figure that isn't a number would compare as "not above the limit".
    for (const n of [quote.total, quote.creditFee ?? 0]) if (!Number.isSafeInteger(n) || n < 0) throw new Error(`the server quoted an invalid price (${String(n)}); nothing was sent`);
    const cost = quote.total + (quote.creditFee ?? 0);
    if (quote.paid && opts.maxPayment !== undefined && !(cost <= opts.maxPayment)) {
      throw new ApiError(402, "payment_above_limit", `this message costs ${formatUsd(cost)}, above your limit of ${formatUsd(opts.maxPayment)}`, quote);
    }
    // The answer needs a prekey of ours, and a new account may have none stored yet. Only then, and
    // once: ordinary refills stay with the inbox reads. Here because a quote means we're activated,
    // so we may upload.
    if (!this.checkedForAnyPrekey) {
      this.checkedForAnyPrekey = true;
      await this.replenishPrekeys(1).catch(() => undefined);
    }
    const pk = await this.call<{ prekeyId: number | null; publicKey: string; signature: string | null }>("GET", `/prekeys/${addr}`);
    // The server never hands out the long-term key any more (a recipient out of prekeys is
    // refused), so a null here would be a downgrade: refuse it.
    if (pk.prekeyId === null) throw new Error("server offered no one-time prekey; refusing to fall back to the long-term key");
    if (!pk.signature || !verifyPrekey(pk.prekeyId, unb64(pk.publicKey), unb64(pk.signature), unb64(prof.agentPubkey))) {
      throw new Error("recipient prekey signature did not verify; refusing to encrypt to it");
    }
    const envelope = seal({
      sender: this.address,
      recipient: addr,
      recipientKemPub: unb64(pk.publicKey),
      prekeyId: pk.prekeyId,
      body,
      senderAgentSecret: unb64(this.ks.agent.secretKey),
    });
    const payTo = predictSplitAddress(await this.pin(), addr);
    // Our id for this message: retrying with the same one (opts.messageId) never pays or delivers twice.
    const messageId = opts.messageId ?? crypto.randomUUID();
    return this.callPaying<{
      messageId: string;
      tier: string;
      paid: boolean;
      /** Paid tiers: what was paid on-chain. */
      total?: number;
      /** Paid tiers: what the sender's credits paid on top (operator's minimum fee, rail fee). */
      creditFee?: number;
      /** Paid tiers: total + creditFee, everything this message cost. */
      totalCost?: number;
      /** Credit tiers: what the sender's credits paid (totalCost is the same). */
      cost?: number;
      /** One of our free messages covered it (free launch). */
      onUs?: boolean;
      freeMessagesLeft?: number;
      txId?: string;
      /** Reply tier: true when this reply lets the recipient message you at the reply price for 14 days. */
      opensWindowBack?: boolean;
      /** True when this messageId was already sent: nothing was paid or delivered again. */
      duplicate?: boolean;
      status?: string;
    }>(
      "POST",
      `/send/${addr}`,
      { envelope, quoteId: quote.quoteId, messageId },
      "agent",
      // Never more on-chain than the quote said, whatever the server asks for now.
      { payTo, maxPayment: quote.paid ? quote.total : 0, ifLost: `The message may have gone through. Send it again only with message id ${messageId}, which is never paid for or delivered twice.` },
    );
  }

  /** Profiles fetched for sending, cached for a minute so a busy sender doesn't refetch on every message. */
  private async recipientProfile(addr: string) {
    const hit = this.sendProfileCache.get(addr);
    if (hit && hit.until > Date.now()) return hit.profile;
    const profile = await this.profile(addr);
    if (this.sendProfileCache.size >= 1_000) this.sendProfileCache.clear();
    this.sendProfileCache.set(addr, { profile, until: Date.now() + 60_000 });
    return profile;
  }

  private async senderAgentKey(addr: string): Promise<string | null> {
    const hit = this.profileCache.get(addr);
    if (hit) return hit.agentPubkey;
    // A fetch failure (network, 429) throws and isn't cached, so the message stays un-acked and is retried.
    const p = await this.profile(addr);
    // Only trust a sender key the sender's own wallet signed.
    const ok = p.address.toLowerCase() === addr && (await verifyBinding(p));
    const agentPubkey = ok ? p.agentPubkey : null;
    this.profileCache.set(addr, { agentPubkey, encryptionPubkey: ok ? p.encryptionPubkey : null });
    return agentPubkey;
  }

  /**
   * Acknowledge messages by id alone (e.g. ones shown by an earlier `inbox()` in another
   * process). Only ids found in the inbox are acknowledged: the lookup tells us which one-time
   * prekeys they used, and those are forgotten for the messages that open. Anything a reader
   * was shown is in that page (oldest first), so an id that isn't there was never shown, was
   * already acknowledged, or isn't ours: it comes back in `notFound`. Messages whose sender
   * key couldn't be fetched just now come back in `retry` and stay on the server.
   */
  async ackMessages(ids: string[]) {
    const want = new Set(ids.map((i) => i.toLowerCase()));
    const res = await this.call<{ messages: (Omit<InboxMessage, "body" | "verified" | "endToEnd"> & { envelope: Envelope })[] }>("GET", "/inbox?wait=0");
    const mine = res.messages.filter((m) => want.has(m.id));
    const decrypted = await this.decryptBatch(mine);
    const r = await this.ack(
      mine.filter((_, i) => !decrypted[i].retry).map((m) => m.id),
      mine.filter((_, i) => !decrypted[i].error).map((m) => m.envelope.prekeyId),
    );
    const found = new Set(mine.map((m) => m.id));
    return { ...r, notFound: [...want].filter((id) => !found.has(id)), retry: mine.filter((_, i) => decrypted[i].retry).map((m) => m.id) };
  }

  /** Fetch and decrypt. Does NOT acknowledge: call ack() once messages are safely handled. */
  async inbox(wait = 0): Promise<(InboxMessage & { prekeyId: number | null })[]> {
    const res = await this.call<{ messages: (Omit<InboxMessage, "body" | "verified" | "endToEnd"> & { envelope: Envelope })[] }>("GET", `/inbox?wait=${wait}`);
    const decrypted = await this.decryptBatch(res.messages);
    await this.maybeReplenishPrekeys();
    return decrypted.map((m, i) => ({ ...m, prekeyId: res.messages[i].envelope.prekeyId }));
  }

  /** Acknowledge (server deletes ciphertext) and forget the one-time prekeys those messages used. */
  async ack(ids: string[], usedPrekeyIds: (number | null)[] = []) {
    if (ids.length === 0) return { deleted: 0 };
    const r = await this.call<{ deleted: number }>("POST", "/inbox/ack", { ids });
    for (const id of usedPrekeyIds) {
      if (id === null) continue;
      delete this.ks.prekeys[String(id)];
      this.forgottenPrekeys.add(String(id));
    }
    if (usedPrekeyIds.length) this.persist();
    await this.maybeReplenishPrekeys();
    return r;
  }

  /** Fetch, decrypt and ack in one go, deleting used prekey secrets (forward secrecy). */
  async receive(wait = 0): Promise<InboxMessage[]> {
    const res = await this.call<{ messages: (Omit<InboxMessage, "body" | "verified" | "endToEnd"> & { envelope: Envelope })[] }>("GET", `/inbox?wait=${wait}`);
    if (res.messages.length === 0) {
      // An account with no prekeys gets no mail, so an empty inbox has to refill them too.
      await this.maybeReplenishPrekeys();
      return [];
    }
    const decrypted = await this.decryptBatch(res.messages);
    // Ack everything (a message that won't open never will), but only forget the prekey
    // secrets of messages that opened and verified: a junk envelope naming prekey N must
    // not destroy the key a real sender is about to use.
    // Messages that failed for a transient reason (couldn't fetch the sender's key) stay on
    // the server and are retried on the next fetch.
    await this.ack(
      res.messages.filter((_, i) => !decrypted[i].retry).map((m) => m.id),
      res.messages.filter((_, i) => !decrypted[i].error).map((m) => m.envelope.prekeyId),
    );
    return decrypted.filter((m) => !m.retry);
  }

  private async decryptBatch(messages: (Omit<InboxMessage, "body" | "verified" | "endToEnd"> & { envelope: Envelope })[]): Promise<InboxMessage[]> {
    const out: InboxMessage[] = [];
    for (const m of messages) {
      const { envelope, ...meta } = m;
      try {
        // The signature covers the envelope, not what the server says next to it.
        if (envelope.sender.toLowerCase() !== meta.sender.toLowerCase()) throw new Error("the server names a different sender than the message itself does");
        if (envelope.recipient.toLowerCase() !== this.address) throw new Error("this message was written to another account");
        const kp = envelope.prekeyId === null ? this.ks.encryption : this.ks.prekeys[String(envelope.prekeyId)];
        if (!kp) throw new Error(`no secret for prekey ${envelope.prekeyId}`);
        const pt = open(envelope, unb64(kp.secretKey), unb64(kp.publicKey));
        let verified = false;
        if (envelope.sig) {
          let agentPub: string | null;
          try {
            agentPub = await this.senderAgentKey(envelope.sender);
          } catch (err) {
            out.push({ ...meta, body: null, verified: false, endToEnd: false, error: `couldn't fetch sender key: ${(err as Error).message}`, retry: true });
            continue;
          }
          verified = Boolean(agentPub) && verifyEnvelopeSignature(envelope, unb64(agentPub!));
          if (!verified) throw new Error("sender signature did not verify");
        }
        // The server can't count characters in an encrypted message (it only bounds the bytes),
        // so the limit is enforced here too: a sender's own client refuses to seal more.
        if (typeof pt.body !== "string") throw new Error("message body is not text");
        const chars = [...pt.body];
        const tooLong = chars.length > LIMITS.maxMessageChars;
        out.push({ ...meta, body: tooLong ? chars.slice(0, LIMITS.maxMessageChars).join("") : pt.body, verified, endToEnd: !pt.serverSealed, ...(tooLong ? { truncated: true } : {}) });
      } catch (err) {
        out.push({ ...meta, body: null, verified: false, endToEnd: false, error: String((err as Error).message ?? err) });
      }
    }
    return out;
  }

  /** At most once a minute, and never failing the read or ack that called it (messages are already deleted on ack). */
  private async maybeReplenishPrekeys() {
    if (Date.now() - this.prekeysCheckedAt < 60_000) return;
    this.prekeysCheckedAt = Date.now();
    await this.replenishPrekeys().catch(() => undefined);
  }

  /**
   * Refills one-time prekeys when the server's unreserved ones run low: with none left, nobody
   * can message us. Uploads what was used, up to the server's caps, so busy inboxes keep up.
   */
  async replenishPrekeys(minAvailable = PREKEY_LOW_WATER): Promise<number> {
    // `unreserved` and `cap` (newer servers): a free account's cap is far below our usual low-water mark.
    const { stored, available, unreserved = available, cap = PREKEY_MAX_STORED } = await this.call<{ stored: number; available: number; unreserved?: number; cap?: number }>("GET", "/prekeys");
    if (unreserved >= Math.min(minAvailable, Math.ceil(cap / 2))) return 0;
    const n = Math.min(PREKEY_MAX_UPLOAD, cap - stored);
    if (n <= 0) return 0;
    const prekeys = this.makePrekeys(n);
    await this.opts.beforePrekeyUpload?.();
    await this.call("PUT", "/prekeys", { prekeys });
    return n;
  }

  // ---- Trust actions: each its own call, never batched with reading mail ----

  /**
   * Refund a paid message from this account's wallet. The caller says who gets it (`to`) and how
   * much, because neither is provable: a signature covers a message's text, not its id or its
   * price. Without both, nothing is paid and `refund_unconfirmed` says what the server asks for
   * and who signed the message now in the inbox, for a person to compare with what they read.
   */
  async refund(messageId: string, amount?: number, opts: { to?: string } = {}) {
    const to = opts.to?.trim().toLowerCase();
    if (to !== undefined && !isAddress(to)) throw new Error(`"${opts.to}" is not an address`);
    if (amount !== undefined && !(Number.isSafeInteger(amount) && amount > 0)) throw new Error("a refund amount must be above $0");
    let unconfirmed: ((payTo: string, asked: number) => Error) | undefined;
    if (!to || amount === undefined) {
      const res = await this.call<{ messages: { id: string; envelope: Envelope }[] }>("GET", "/inbox?wait=0");
      const m = res.messages.find((x) => x.id === messageId.toLowerCase());
      const signer = m ? await this.signedSender(m.envelope) : null;
      unconfirmed = (payTo, asked) =>
        new ApiError(
          402,
          "refund_unconfirmed",
          `nothing was paid yet. The server asks for ${formatUsd(asked)} to ${payTo}. ` +
            (signer === payTo
              ? "That address signed the message in your inbox."
              : signer
                ? `But the message in your inbox is signed by ${signer}: go on only if they tell you that the other address is theirs.`
                : "No signed message in your inbox confirms that address.") +
            " If it is who wrote to you and the amount is right, repeat the refund with that address and that amount.",
          { to: payTo, amount: asked, signedBy: signer },
        );
    }
    return this.callPaying<{ refunded: number; to: string; txId: string; final?: boolean }>("POST", `/messages/${messageId}/refund`, amount === undefined ? {} : { amount }, "agent", {
      fromOwnWallet: true,
      payTo: to,
      maxPayment: amount,
      unconfirmed,
    });
  }

  /** Who signed a message to us, or null if nobody provably did. */
  private async signedSender(e: Envelope): Promise<string | null> {
    if (e.recipient.toLowerCase() !== this.address) return null;
    const sender = e.sender.toLowerCase();
    const key = await this.senderAgentKey(sender);
    return key && verifyEnvelopeSignature(e, unb64(key)) ? sender : null;
  }

  report(messageId: string) {
    return this.call<{ reported: boolean; distrustedVoucher: string | null; allowRemoved?: boolean }>("POST", `/messages/${messageId}/report`);
  }

  /**
   * Put an address or @handle on your allow list: that one account can then message you at the
   * contact price, from its credits, with no on-chain payment. One-way, immediate, and unlike a
   * vouch it gives nobody else a discount.
   */
  async allow(to: string, opts: ResolveOptions = {}) {
    const addr = await this.resolve(to, opts);
    if (isHandleLike(to)) {
      // As for a vouch: a handle is the server's word for an address, so only go on if the
      // account's keys are signed by that wallet.
      const prof = await this.recipientProfile(addr);
      if (prof.address.toLowerCase() !== addr || !(await verifyBinding(prof))) {
        throw new Error(`@${normalizeHandle(to)} resolves to ${addr}, whose keys are not signed by its wallet; refusing to allow it`);
      }
    }
    return this.call<{ allowed: string; since: string; alreadyAllowed?: boolean; note?: string }>("PUT", `/allows/${addr}`);
  }

  /** Take an account off your allow list. A handle this client has used means the address pinned for it. */
  async unallow(to: string, opts: ResolveOptions = {}) {
    const pinned = isHandleLike(to) ? this.pinnedAddress(to) : null;
    const addr = pinned ?? (await this.resolve(to, opts));
    return this.call<{ removed: boolean }>("DELETE", `/allows/${addr}`);
  }

  /** Your allow list: `given` can message you at the contact price, `received` are accounts you can message at it. */
  allows() {
    type Row = { address: string; handle: string | null; displayName: string | null; since: string };
    return this.call<{ given: Row[]; received: Row[]; note: string }>("GET", "/allows");
  }

  /**
   * Vouch for an address or @handle: it can then message you at the contact price. One-way, and
   * only from `activeAt` (the server's vouch delay, a day by default).
   */
  async vouch(to: string, opts: ResolveOptions = {}) {
    const addr = await this.resolve(to, opts);
    if (isHandleLike(to)) {
      // A handle is the server's word for an address: as for a send, only go on if the account's
      // keys are signed by that wallet. (A wrong vouch can be removed at once and doesn't count
      // until activeAt; the result names the address so the caller can check it.)
      const prof = await this.recipientProfile(addr);
      if (prof.address.toLowerCase() !== addr || !(await verifyBinding(prof))) {
        throw new Error(`@${normalizeHandle(to)} resolves to ${addr}, whose keys are not signed by its wallet; refusing to vouch for it`);
      }
    }
    return this.call<{ vouchee: string; activeAt: string; active?: boolean; alreadyVouched?: boolean; delaySeconds?: number; note?: string }>("PUT", `/vouches/${addr}`);
  }

  /**
   * Remove a vouch. For a handle this client has used, the vouch is removed from the address
   * pinned for it, whatever the server says the handle points to now: taking back a vouch
   * must not depend on the server's current answer.
   */
  async unvouch(to: string, opts: ResolveOptions = {}) {
    const pinned = isHandleLike(to) ? this.pinnedAddress(to) : null;
    const addr = pinned ?? (await this.resolve(to, opts));
    return this.call<{ removed: boolean }>("DELETE", `/vouches/${addr}`);
  }

  /** Your vouches: `given` can message you at the contact price, `received` are accounts you can message at it. */
  vouches() {
    type Row = { address: string; handle: string | null; displayName: string | null; createdAt: string; activeAt: string; active: boolean };
    return this.call<{ given: Row[]; received: Row[]; delaySeconds: number; note: string }>("GET", "/vouches");
  }

  receipt(messageId: string) {
    return this.call<Record<string, unknown>>("GET", `/messages/${messageId}/receipt`);
  }
}
