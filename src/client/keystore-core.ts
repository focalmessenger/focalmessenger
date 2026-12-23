// The parts of the keystore that need no disk, so they also run in a browser: the keystore's
// shape, making a new one, and (for web accounts) deriving every long-term key from one
// account secret. File storage is in keystore.ts.
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha384 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { b64, bytesToHex, unb64, utf8ToBytes } from "../protocol/bytes";
import { kem, sig } from "../protocol/crypto";

export interface StoredKeyPair {
  publicKey: string;
  secretKey: string;
}

export interface Keystore {
  version: 1;
  name: string;
  server: string;
  address: string;
  walletPrivateKey: `0x${string}`;
  owner: StoredKeyPair;
  agent: StoredKeyPair;
  encryption: StoredKeyPair;
  prekeys: Record<string, StoredKeyPair>;
  nextPrekeyId: number;
  /** Payment parameters pinned on first contact with the server (trust on first use). */
  pinned?: PinnedNetwork;
  /**
   * Handle → address as first seen, per server (trust on first use). If the server later maps a
   * handle somewhere else, the client refuses until told to accept the new address.
   */
  handlePins?: Record<string, Record<string, string>>;
}

export interface PinnedNetwork {
  network: string;
  asset: string;
  splitFactory: string;
  operator: string;
  operatorCutBps: number;
}

const pair = (kp: { publicKey: Uint8Array; secretKey: Uint8Array }): StoredKeyPair => ({ publicKey: b64(kp.publicKey), secretKey: b64(kp.secretKey) });

export function newKeystore(name: string, server: string, walletPrivateKey?: `0x${string}`): Keystore {
  const wk = walletPrivateKey ?? generatePrivateKey();
  return {
    version: 1,
    name,
    server,
    address: privateKeyToAccount(wk).address.toLowerCase(),
    walletPrivateKey: wk,
    owner: pair(sig.keygen()),
    agent: pair(sig.keygen()),
    encryption: pair(kem.keygen()),
    prekeys: {},
    nextPrekeyId: 1,
  };
}


// ---- Account secret (web accounts) ----
//
// A web account has no keystore file. It has one 32-byte secret that the person or agent keeps,
// and every long-term key is derived from it, so pasting the secret into any browser brings
// the account back. One-time prekeys are still random and travel in the encrypted state backup
// (state.ts), not in the secret. Deleting a used prekey protects old mail from someone who
// later gets the secret only as far as old copies of that backup are really gone: the key that
// seals every copy comes from the same secret.

const SECRET_PREFIX = "fmsk1_";
const SECRET_SALT = utf8ToBytes("focalmessenger/account-secret/v1");
const derive = (secret: Uint8Array, label: string): Uint8Array => hkdf(sha384, secret, SECRET_SALT, utf8ToBytes(label), 32);
const checksum = (secret: Uint8Array): Uint8Array => sha384(new Uint8Array([...utf8ToBytes(SECRET_PREFIX), ...secret])).subarray(0, 4);

/** A new account secret as the string to show and save: `fmsk1_` + 36 bytes of base64url (32 secret + 4 checksum). */
export function newAccountSecret(): string {
  return encodeAccountSecret(randomBytes(32));
}

export function encodeAccountSecret(secret: Uint8Array): string {
  if (secret.length !== 32) throw new Error("an account secret is 32 bytes");
  return SECRET_PREFIX + b64(new Uint8Array([...secret, ...checksum(secret)]));
}

/** The 32 bytes behind an account secret string. Throws on a typo or a cut-off paste. */
export function parseAccountSecret(text: string): Uint8Array {
  const t = text.trim();
  if (!t.startsWith(SECRET_PREFIX)) throw new Error(`an account secret starts with ${SECRET_PREFIX}`);
  const raw = unb64(t.slice(SECRET_PREFIX.length));
  if (raw.length !== 36) throw new Error("that account secret is the wrong length; paste all of it");
  const secret = raw.subarray(0, 32);
  const sum = checksum(secret);
  if (!raw.subarray(32).every((b, i) => b === sum[i])) throw new Error("that account secret has a typo in it (its checksum doesn't match)");
  return new Uint8Array(secret);
}

/** The key that seals this account's state backup. */
export function stateKeyFromSecret(secret: Uint8Array): Uint8Array {
  return derive(secret, "state-key");
}

/** The whole keystore for an account secret: same secret, same wallet and keys, every time. No prekeys yet. */
export function keystoreFromSecret(secretText: string, name: string, server: string): Keystore {
  const secret = parseAccountSecret(secretText);
  // A 32-byte string is a valid secp256k1 key except with negligible probability; the counter
  // makes the derivation total anyway.
  let wk: `0x${string}` | undefined;
  for (let n = 0; !wk; n++) {
    const candidate = `0x${bytesToHex(derive(secret, `wallet:${n}`))}` as const;
    try {
      privateKeyToAccount(candidate);
      wk = candidate;
    } catch {
      // out of range: try the next one
    }
  }
  return {
    version: 1,
    name,
    server,
    address: privateKeyToAccount(wk).address.toLowerCase(),
    walletPrivateKey: wk,
    owner: pair(sig.keygenFrom(derive(secret, "owner"))),
    agent: pair(sig.keygenFrom(derive(secret, "agent"))),
    encryption: pair(kem.keygenFrom(derive(secret, "encryption"))),
    prekeys: {},
    nextPrekeyId: 1,
  };
}
