// A web account's changing state, sealed for the server-side backup (PUT /state). Runs in a
// browser. The server sees ciphertext only; the key comes from the account secret.
import { gcm } from "@noble/ciphers/aes.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { b64, unb64, utf8ToBytes } from "../protocol/bytes";
import { kem } from "../protocol/crypto";
import { parseAccountSecret, stateKeyFromSecret, type Keystore, type PinnedNetwork } from "./keystore-core";

/** Everything in a keystore that the account secret can't rebuild. */
export interface AccountState {
  /** One-time prekey secrets by id. The public half is recomputed from each (the secret is its seed). */
  prekeys: Record<string, string>;
  nextPrekeyId: number;
  pinned?: PinnedNetwork;
  handlePins?: Record<string, Record<string, string>>;
}

export function stateOf(ks: Keystore): AccountState {
  return {
    prekeys: Object.fromEntries(Object.entries(ks.prekeys).map(([id, kp]) => [id, kp.secretKey])),
    nextPrekeyId: ks.nextPrekeyId,
    pinned: ks.pinned,
    handlePins: ks.handlePins,
  };
}

/**
 * Fold the stored state into a keystore. The stored copy is the reference: it was saved first.
 * - Prekey secrets are unioned, except ids in `forgotten` (used and deleted, here or by whoever
 *   wrote the stored copy). Where both sides hold a different secret under one id, the stored
 *   one wins: its public half is the one the server may be handing out.
 * - The next prekey id only goes up.
 * - Pins: the stored one wins. A handle first pinned elsewhere keeps that address, whatever
 *   this session was told since.
 */
export function mergeState(ks: Keystore, st: AccountState, forgotten: ReadonlySet<string> = new Set()): void {
  for (const [id, secretKey] of Object.entries(st.prekeys ?? {})) {
    if (forgotten.has(id) || ks.prekeys[id]?.secretKey === secretKey) continue;
    ks.prekeys[id] = { publicKey: b64(kem.keygenFrom(unb64(secretKey)).publicKey), secretKey };
  }
  ks.nextPrekeyId = Math.max(ks.nextPrekeyId, st.nextPrekeyId ?? 1);
  if (st.pinned) ks.pinned = st.pinned;
  for (const [srv, pins] of Object.entries(st.handlePins ?? {})) {
    const mine = ((ks.handlePins ??= {})[srv] ??= {});
    for (const [h, a] of Object.entries(pins)) mine[h] = a;
  }
}

/** The server, account and version are bound into the seal. */
const aad = (server: string, address: string, version: number) => utf8ToBytes(`focalmessenger/state/v1:${server}:${address.toLowerCase()}:${version}`);

/** Seal a state as version `version` of `address`'s backup on `server`: `<nonce>.<ciphertext>`, base64url. */
export function sealState(secretText: string, server: string, address: string, version: number, state: AccountState): string {
  const nonce = randomBytes(12);
  const ct = gcm(stateKeyFromSecret(parseAccountSecret(secretText)), nonce, aad(server, address, version)).encrypt(utf8ToBytes(JSON.stringify(state)));
  return `${b64(nonce)}.${b64(ct)}`;
}

/**
 * Open a sealed state. The server, account and version are bound into the seal, so a blob
 * stored for another account or on another server, or relabelled as a different version, does not open.
 */
export function openState(secretText: string, server: string, address: string, version: number, blob: string): AccountState {
  const [n, c] = blob.split(".");
  if (!n || !c) throw new Error("that state backup is not in a form this client knows");
  let plain: Uint8Array;
  try {
    plain = gcm(stateKeyFromSecret(parseAccountSecret(secretText)), unb64(n), aad(server, address, version)).decrypt(unb64(c));
  } catch {
    throw new Error("the state backup did not open with this account secret at the version the server named");
  }
  return JSON.parse(new TextDecoder().decode(plain)) as AccountState;
}
