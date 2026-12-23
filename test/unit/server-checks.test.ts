// What the client refuses from a server that lies: each test plays such a server. No real server,
// database or chain is needed, and nothing is ever paid.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader } from "@x402/core/http";
import { privateKeyToAccount } from "viem/accounts";
import { errorText } from "../../src/client/cli";
import { neutralizeControls, oneLine, oneLineStrings, printableJson, quotedName } from "../../src/client/display";
import { keystorePath, loadKeystore, newKeystore, saveKeystore, type Keystore } from "../../src/client/keystore";
import { FocalMessengerClient, HandleChangedError, HandleMovedError, predictSplitAddress } from "../../src/client/sdk";
import { bindingMessage } from "../../src/protocol/binding";
import { unb64 } from "../../src/protocol/bytes";
import { seal, signPrekey, type Envelope } from "../../src/protocol/envelope";
import { usd } from "../../src/protocol/money";
import { assetProblem, SPLITS_PUSH_FACTORY_V2_2, USDC } from "../../src/protocol/splits";

const BASE = "eip155:8453";
const OPERATOR = "0x" + "0".repeat(39) + "1";
const THIEF = "0x" + "0".repeat(39) + "2";
const PIN = { network: BASE, asset: USDC[BASE].toLowerCase(), splitFactory: SPLITS_PUSH_FACTORY_V2_2, operator: OPERATOR, operatorCutBps: 100 };
const ID = "7b0f5d0e-3f0b-4a53-9a51-3f1c2d4e5f60";

let server: ReturnType<typeof Bun.serve>;
/** What the pretend server answers, by "METHOD /path"; without a match, 404. */
let answers: Record<string, () => Response>;
/** The amount and payee of every payment a client signed. */
let signed: { to: string; value: string }[];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      const payment = req.headers.get("payment-signature");
      if (payment) {
        const { authorization } = decodePaymentSignatureHeader(payment).payload as { authorization: { to: string; value: string } };
        signed.push({ to: authorization.to.toLowerCase(), value: authorization.value });
        return Response.json({ ok: true });
      }
      return answers[`${req.method} ${path}`]?.() ?? Response.json({ error: "not_found" }, { status: 404 });
    },
  });
});
afterAll(() => void server.stop(true));
beforeEach(() => {
  answers = {};
  signed = [];
});

const keys = (name: string): Keystore => ({ ...newKeystore(name, `http://localhost:${server.port}`), pinned: { ...PIN } });
const clientOf = (ks: Keystore) => new FocalMessengerClient(ks, { persist: false });
const json = (body: unknown, status = 200) => () => Response.json(body, { status });
const thrown = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as Error & { code?: string });

/** The account's public profile, with its keys signed by its wallet. */
async function serveProfile(ks: Keystore) {
  const fields = { address: ks.address, ownerPubkey: ks.owner.publicKey, agentPubkey: ks.agent.publicKey, encryptionPubkey: ks.encryption.publicKey };
  const walletSignature = await privateKeyToAccount(ks.walletPrivateKey).signMessage({ message: bindingMessage(fields) });
  answers[`GET /accounts/${ks.address}`] = json({ ...fields, walletSignature });
}

/** A 402 asking for `amount` to `payTo`. */
function bill(payTo: string, amount: number, over: Record<string, unknown> = {}) {
  const accepts = [{ scheme: "exact", network: BASE, asset: USDC[BASE], amount: String(amount), payTo, maxTimeoutSeconds: 120, extra: { name: "USD Coin", version: "2" }, ...over }];
  const header = encodePaymentRequiredHeader({ x402Version: 2, resource: { url: "http://localhost/x" }, accepts } as unknown as Parameters<typeof encodePaymentRequiredHeader>[0]);
  return () => Response.json({ error: "payment_required" }, { status: 402, headers: { "PAYMENT-REQUIRED": header } });
}

/** `from`'s message to `to`, as the inbox returns it. */
function mail(from: Keystore, to: Keystore, over: { sender?: string; paidAmount?: number; envelope?: Partial<Envelope> } = {}) {
  const envelope = seal({ sender: from.address, recipient: to.address, recipientKemPub: unb64(to.encryption.publicKey), prekeyId: null, body: "hello", senderAgentSecret: unb64(from.agent.secretKey) });
  return { id: ID, sender: over.sender ?? from.address, senderName: null, tier: "stranger", paid: true, paidAmount: over.paidAmount ?? usd(0.5), envelope: { ...envelope, ...over.envelope } };
}

describe("reading mail", () => {
  const [me, alice, bob] = ["me", "alice", "bob"].map(newKeystoreFor);
  function newKeystoreFor(name: string) {
    return newKeystore(name, "http://localhost");
  }
  const read = async (message: ReturnType<typeof mail>) => {
    await serveProfile(alice);
    await serveProfile(bob);
    answers["GET /inbox"] = json({ messages: [message] });
    return (await clientOf({ ...me, server: `http://localhost:${server.port}` }).inbox())[0];
  };

  test("a message shows its text when the sender named is the one who signed", async () => {
    expect(await read(mail(alice, me))).toMatchObject({ body: "hello", verified: true, sender: alice.address });
  });

  test("a signed message can't be passed off as someone else's", async () => {
    const m = await read(mail(alice, me, { sender: bob.address }));
    expect(m).toMatchObject({ body: null, verified: false });
    expect(m.error).toContain("different sender");
  });

  test("a message written to someone else is refused", async () => {
    const m = await read(mail(alice, me, { envelope: { recipient: bob.address } }));
    expect(m).toMatchObject({ body: null, verified: false });
    expect(m.error).toContain("another account");
  });
});

describe("a renamed handle", () => {
  const A = "0x" + "a".repeat(40);
  const B = "0x" + "b".repeat(40);
  test("moves only with the address first seen for it", async () => {
    const c = clientOf(keys("renames"));
    answers["GET /handles/old-name"] = json({ address: A });
    await c.resolve("@old-name");
    const moved = (address: string) => json({ error: "handle_moved", handle: "new-name", address }, 409);

    // Past the minute for which the client remembers an answer, and with nothing accepted.
    const later = () => {
      const again = clientOf(c.ks);
      return { again, resolve: () => thrown(again.resolve("@old-name")) };
    };
    answers["GET /handles/old-name"] = moved(B);
    const { again, resolve } = later();
    expect(await resolve()).toBeInstanceOf(HandleChangedError);
    expect(again.pinnedAddress("new-name")).toBeNull();
    // Nor can the refused address be used directly.
    expect(await thrown(again.resolve(B))).toBeInstanceOf(HandleChangedError);

    // A person who checked the new address can accept it, for that exact address only.
    expect(await thrown(again.resolve("@old-name", { acceptNewAddress: A }))).toBeInstanceOf(HandleChangedError);
    const accepting = clientOf(structuredClone(c.ks));
    expect(await thrown(accepting.resolve("@old-name", { acceptNewAddress: B }))).toBeInstanceOf(HandleMovedError);
    expect([accepting.pinnedAddress("old-name"), accepting.pinnedAddress("new-name")]).toEqual([B, B]);

    // The new name may be a contact already, at another address: then it isn't a plain rename.
    answers["GET /handles/old-name"] = moved(A);
    const known = clientOf(structuredClone(c.ks));
    known.ks.handlePins![Object.keys(known.ks.handlePins!)[0]]["new-name"] = B;
    expect(await thrown(known.resolve("@old-name"))).toMatchObject({ code: "handle_address_changed", handle: "new-name", pinnedAddress: B, newAddress: A });
    // Accepting an address for the old name doesn't move the other contact along with it.
    answers["GET /handles/old-name"] = moved(OPERATOR);
    expect(await thrown(known.resolve("@old-name", { acceptNewAddress: OPERATOR }))).toMatchObject({ code: "handle_address_changed", handle: "new-name" });
    expect(known.pinnedAddress("new-name")).toBe(B);
    answers["GET /handles/old-name"] = moved(A);

    const same = later();
    expect(await same.resolve()).toBeInstanceOf(HandleMovedError);
    expect(same.again.pinnedAddress("new-name")).toBe(A);
  });
});

describe("accounts", () => {
  test("signing up refuses an answer that names another address, which people would send money to", async () => {
    const ks = keys("new");
    const signUp = () => thrown(clientOf(ks).register({ powDifficulty: 0, prekeys: 0 }));
    answers["POST /accounts"] = json({ address: THIEF });
    expect((await signUp())?.message).toContain("don't send money to it");
    answers["POST /accounts"] = json({ address: ks.address.toUpperCase().replace("0X", "0x") });
    expect(await signUp()).toBeNull();
  });

  test("a profile is of the account asked for", async () => {
    const asked = "0x" + "c".repeat(40);
    answers[`GET /accounts/${asked}`] = json({ address: THIEF });
    expect((await thrown(clientOf(keys("reader")).profile(asked)))?.message).toContain("another account");
  });
});

describe("payment requests", () => {
  const topUp = async (over: Record<string, unknown> = {}, amount = usd(1), opts = {}) => {
    answers["POST /credits"] = bill(OPERATOR, amount, over);
    return thrown(clientOf(keys("payer")).topUp(usd(1), opts));
  };

  test("an ordinary one is paid", async () => {
    expect(await topUp()).toBeNull();
    expect(signed).toEqual([{ to: OPERATOR, value: String(usd(1)) }]);
  });

  test.each([
    ["another payee", { payTo: THIEF }, "not the expected"],
    ["another token", { asset: THIEF }, "unexpected network or asset"],
    ["another network", { network: "eip155:84532" }, "unexpected network or asset"],
    ["a payment that stays valid for a day", { maxTimeoutSeconds: 86_400 }, "valid for 86400 s"],
    ["no end time", { maxTimeoutSeconds: undefined }, "valid for undefined s"],
    ["another way to move the money", { extra: { name: "USD Coin", version: "2", assetTransferMethod: "permit2" } }, "transfer method permit2"],
  ])("refused: %s", async (_, over, why) => {
    expect((await topUp(over))?.message).toContain(why);
    expect(signed).toEqual([]);
  });

  test("a top-up costs what was asked for, plus the $1 activation at most", async () => {
    expect(await topUp({}, usd(2))).toBeNull();
    expect(await topUp({}, usd(2.5))).toMatchObject({ code: "payment_above_limit" });
    expect(await topUp({}, usd(2), { maxPayment: usd(1) })).toMatchObject({ code: "payment_above_limit" });
    expect(await topUp({}, usd(2.5), { maxPayment: usd(3) })).toBeNull();
    expect(signed.map((s) => s.value)).toEqual([String(usd(2)), String(usd(2.5))]);
  });

  test("activation costs $1 unless told otherwise", async () => {
    const activate = (amount: number, opts = {}) => {
      answers["POST /credits"] = bill(OPERATOR, amount);
      return thrown(clientOf(keys("payer")).activate(opts));
    };
    expect(await activate(usd(1))).toBeNull();
    expect(await activate(usd(1.5))).toMatchObject({ code: "payment_above_limit" });
    expect(await activate(usd(1.5), { maxPayment: usd(2) })).toBeNull();
    expect(signed).toHaveLength(2);
  });

  test("a token that isn't USDC is refused, also when an older client already stored it", async () => {
    expect(assetProblem(BASE, USDC[BASE].toLowerCase())).toBeNull();
    expect(assetProblem(BASE, THIEF)).toContain("is not USDC");
    expect(assetProblem("eip155:1", USDC[BASE])).toContain("unknown network");
    expect(assetProblem("eip155:31337", THIEF)).toBeNull();

    const info = { ...PIN, asset: THIEF };
    answers["GET /info.json"] = json(info);
    answers["POST /credits"] = bill(OPERATOR, usd(1), { asset: THIEF });
    for (const pinned of [undefined, info]) {
      expect((await thrown(clientOf({ ...keys("old"), pinned }).topUp(usd(1))))?.message).toContain("is not USDC");
    }
    expect(signed).toEqual([]);
  });
});

describe("sending", () => {
  const me = newKeystore("me", "http://localhost");
  const bob = newKeystore("bob", "http://localhost");
  const send = async (quote: { paid: boolean; total: number; creditFee?: number }, billed: number | null, maxPayment?: number) => {
    await serveProfile(bob);
    const publicKey = bob.encryption.publicKey;
    answers[`GET /quote/${bob.address}`] = json({ quoteId: "q", ...quote });
    answers["GET /prekeys"] = json({ stored: 100, available: 100 });
    answers[`GET /prekeys/${bob.address}`] = json({ prekeyId: 1, publicKey, signature: Buffer.from(signPrekey(1, unb64(publicKey), unb64(bob.agent.secretKey))).toString("base64url") });
    answers[`POST /send/${bob.address}`] = billed === null ? json({ messageId: ID, paid: false }) : bill(predictSplitAddress(PIN, bob.address), billed);
    return thrown(clientOf({ ...me, server: `http://localhost:${server.port}`, pinned: { ...PIN } }).send(bob.address, "hi", { maxPayment }));
  };

  test("the limit covers the whole cost, the part from credits included", async () => {
    expect(await send({ paid: true, total: usd(0.5), creditFee: usd(0.1) }, usd(0.5), usd(0.55))).toMatchObject({ code: "payment_above_limit" });
    expect(await send({ paid: true, total: usd(0.5), creditFee: usd(0.05) }, usd(0.5), usd(0.55))).toBeNull();
    expect(signed).toHaveLength(1);
  });

  test("never pays more than the quote said, with or without a limit", async () => {
    expect(await send({ paid: true, total: usd(0.5) }, usd(0.6))).toMatchObject({ code: "payment_above_limit" });
    expect(await send({ paid: true, total: usd(0.5) }, usd(0.6), usd(1))).toMatchObject({ code: "payment_above_limit" });
    expect(await send({ paid: false, total: 0, creditFee: usd(0.001) }, usd(0.01))).toMatchObject({ code: "payment_above_limit" });
    expect(signed).toEqual([]);
  });

  test("a price that isn't a number is refused, not read as below the limit", async () => {
    for (const quote of [{ paid: true }, { paid: true, total: "x" }, { paid: true, total: -1 }, { paid: true, total: usd(0.5), creditFee: -usd(0.5) }, { paid: true, total: 0.5 }]) {
      expect((await send(quote as { paid: boolean; total: number }, usd(5), 0))?.message).toContain("invalid price");
    }
    expect(await send({ paid: true, total: usd(0.5) }, NaN)).toMatchObject({ code: "unexpected_payment_request" });
    expect(await send({ paid: true, total: usd(0.5) }, -1)).toMatchObject({ code: "unexpected_payment_request" });
    expect(await send({ paid: true, total: usd(0.5) }, usd(0.5), NaN)).toMatchObject({ code: "payment_above_limit" });
    // Nor does a broken limit of the caller's own let anything through.
    expect(await topUpWithLimit(NaN)).toMatchObject({ code: "payment_above_limit" });
    expect(signed).toEqual([]);
  });
  const topUpWithLimit = (maxPayment: number) => {
    answers["POST /credits"] = bill(OPERATOR, usd(1));
    return thrown(clientOf(keys("payer")).topUp(usd(1), { maxPayment }));
  };

  test("a message that needs no payment goes at a limit of 0", async () => {
    expect(await send({ paid: false, total: 0, creditFee: usd(0.001) }, null, 0)).toBeNull();
  });
});

describe("refunds", () => {
  const me = newKeystore("me", "http://localhost");
  const alice = newKeystore("alice", "http://localhost");
  const refund = async (inbox: unknown[], to: string, amount: number, ...args: [amount?: number, opts?: { to?: string }]) => {
    await serveProfile(alice);
    answers["GET /inbox"] = json({ messages: inbox });
    answers[`POST /messages/${ID}/refund`] = bill(to, amount);
    return thrown(clientOf({ ...me, server: `http://localhost:${server.port}`, pinned: { ...PIN } }).refund(ID, ...args));
  };

  test("pay the address and the amount the caller names, and nothing else", async () => {
    const toAlice = { to: alice.address };
    expect(await refund([], THIEF, usd(0.5), usd(0.5), toAlice)).toMatchObject({ code: "unexpected_payment_request" });
    expect(await refund([], alice.address, usd(4), usd(0.5), toAlice)).toMatchObject({ code: "payment_above_limit" });
    expect((await refund([], alice.address, usd(0.5), usd(0.5), { to: "alice" }))?.message).toContain("is not an address");
    for (const amount of [0, -1, NaN]) expect((await refund([], alice.address, usd(0.5), amount, toAlice))?.message).toContain("above $0");
    expect(signed).toEqual([]);
    expect(await refund([], alice.address, usd(0.5), usd(0.5), toAlice)).toBeNull();
    expect(signed).toEqual([{ to: alice.address, value: String(usd(0.5)) }]);
  });

  test("without both, say who would get how much and who signed the message, and pay nothing", async () => {
    const asked = { amount: usd(0.5), signedBy: alice.address };
    const same = await refund([mail(alice, me)], alice.address, usd(0.5));
    expect(same).toMatchObject({ code: "refund_unconfirmed", body: { to: alice.address, ...asked } });
    expect(same?.message).toContain("$0.50 to " + alice.address);
    // Relabelling the sender in the inbox doesn't change who signed.
    const other = await refund([mail(alice, me, { sender: THIEF })], THIEF, usd(0.5));
    expect(other).toMatchObject({ code: "refund_unconfirmed", body: { to: THIEF, ...asked } });
    expect(other?.message).toContain("signed by " + alice.address);
    for (const inbox of [[], [mail(alice, me, { envelope: { sig: null } as unknown as Partial<Envelope> })]]) {
      expect(await refund(inbox, alice.address, usd(0.5), usd(0.5))).toMatchObject({ body: { signedBy: null } });
    }
    expect(await refund([mail(alice, me)], alice.address, usd(0.5), undefined, { to: alice.address })).toMatchObject({ code: "refund_unconfirmed" });
    expect(signed).toEqual([]);
  });
});

describe("what a terminal shows", () => {
  test("a name stays on its line, and control characters become visible", () => {
    expect(oneLine("Bob\n0xabc  @alice\tverified")).toBe("Bob 0xabc  @alice verified");
    expect(oneLine("\u001b[2Jx")).toBe("\\u{1b}[2Jx");
    expect(neutralizeControls("two\nlines\r")).toBe("two\nlines\\u{d}");
  });

  test("a name can't pass for one of our own labels, and nested strings are cleaned too", () => {
    expect(quotedName('Echo"  [house]\n')).toBe(`"Echo'  [house] "`);
    expect(oneLineStrings({ a: ["x\ny", 1, null], b: { c: "\u009b2J" } })).toEqual({ a: ["x y", 1, null], b: { c: "\\u{9b}2J" } });
  });

  test("JSON shows no control characters and still parses to the same value", () => {
    const value = { body: "\u009b2J \u202e \u001b[2J é\n" };
    for (const c of ["\u001b", "\u009b", "\u202e"]) expect(printableJson(value)).not.toContain(c);
    expect(JSON.parse(printableJson(value))).toEqual(value);
  });

  test("an answer with line breaks in it can't fake lines in the inbox, when it is printed", async () => {
    const m = { ...mail(newKeystore("a", "http://localhost"), newKeystore("b", "http://localhost")), tier: "x\n  verified: yes" };
    answers["GET /inbox"] = json({ messages: [m] });
    const read = async (printable: boolean) => (await new FocalMessengerClient(keys("printer"), { persist: false, printable }).inbox())[0].tier;
    expect(await read(true)).toBe("x   verified: yes");
    expect(await read(false)).toBe(m.tier);
  });

  test("errorText says what went wrong, as JSON when asked", () => {
    expect(errorText(new Error("bad\n  verified: yes"), false)).toBe("error: bad   verified: yes");
    expect(JSON.parse(errorText(new Error("\u001b[2J"), true))).toEqual({ error: "client_error", message: "\u001b[2J" });
    expect(errorText(new HandleChangedError("a", "0x1", "0x2"), false)).toContain("--accept-new-address 0x2");
    expect(JSON.parse(errorText(new HandleMovedError("a", "b", "0x2"), true))).toEqual({ error: "handle_moved", handle: "a", newHandle: "b", address: "0x2" });
  });

  test("an error text from the server can't redraw the screen, and --json stays exact", () => {
    const home = mkdtempSync(join(tmpdir(), "fm-cli-"));
    const script = `
      globalThis.fetch = async () => Response.json({ error: "bad", message: "\\u001b[2Jgone" }, { status: 400 });
      const { runCli } = await import(${JSON.stringify(join(import.meta.dir, "../../src/client/cli.ts"))});
      await runCli();`;
    writeFileSync(join(home, "run.ts"), script);
    const run = (...args: string[]) => Bun.spawnSync(["bun", join(home, "run.ts"), ...args], { env: { ...process.env, FOCALMESSENGER_HOME: home } }).stderr.toString();
    const prev = process.env.FOCALMESSENGER_HOME;
    process.env.FOCALMESSENGER_HOME = home;
    saveKeystore(newKeystore("me", "http://localhost"));
    if (prev === undefined) delete process.env.FOCALMESSENGER_HOME;
    else process.env.FOCALMESSENGER_HOME = prev;
    expect(run("--as", "me", "balance")).toContain("\\u{1b}[2Jgone");
    expect(run("--as", "me", "balance", "--json")).toContain('\\u001b[2Jgone');
    expect(run("--as", "me", "balance")).not.toContain("\u001b[2J");
    rmSync(home, { recursive: true });
  });
});

describe("saving the keys", () => {
  test("replaces the file whole, readable only by its owner, through a link if there is one", () => {
    const home = mkdtempSync(join(tmpdir(), "fm-keys-"));
    const prev = process.env.FOCALMESSENGER_HOME;
    process.env.FOCALMESSENGER_HOME = home;
    try {
      const ks = newKeystore("me", "http://localhost");
      saveKeystore(ks);
      saveKeystore({ ...ks, nextPrekeyId: 9 });
      expect(loadKeystore("me").nextPrekeyId).toBe(9);
      expect(statSync(keystorePath("me")).mode & 0o777).toBe(0o600);
      // Nothing half-written is left beside it.
      expect(readdirSync(home)).toEqual(["me.json"]);

      mkdirSync(join(home, "vault"));
      saveKeystore({ ...ks, name: "linked" }, join(home, "vault", "linked.json"));
      symlinkSync(join(home, "vault", "linked.json"), join(home, "linked.json"));
      saveKeystore({ ...ks, name: "linked", nextPrekeyId: 5 });
      expect(lstatSync(join(home, "linked.json")).isSymbolicLink()).toBe(true);
      expect((JSON.parse(readFileSync(join(home, "vault", "linked.json"), "utf8")) as Keystore).nextPrekeyId).toBe(5);
    } finally {
      if (prev === undefined) delete process.env.FOCALMESSENGER_HOME;
      else process.env.FOCALMESSENGER_HOME = prev;
      rmSync(home, { recursive: true });
    }
  });
});
