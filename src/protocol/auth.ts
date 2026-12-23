// Request signing. Every authenticated request carries an ML-DSA-87 signature
// over a canonical string of method, path, timestamp, nonce and body hash.
import { b64, lp, sha384Hex, utf8ToBytes } from "./bytes";
import { sig } from "./crypto";

export type KeyRole = "agent" | "owner";

export const AUTH_HEADERS = {
  account: "x-m402-account",
  key: "x-m402-key",
  ts: "x-m402-ts",
  nonce: "x-m402-nonce",
  sig: "x-m402-sig",
} as const;

export function canonicalRequest(
  account: string,
  role: KeyRole,
  method: string,
  pathAndQuery: string,
  ts: string,
  nonce: string,
  body: string,
): Uint8Array {
  return lp("focalmessenger-req-v2", account.toLowerCase(), role, method.toUpperCase(), pathAndQuery, ts, nonce, sha384Hex(utf8ToBytes(body)));
}

export function signRequest(opts: {
  account: string;
  role: KeyRole;
  secretKey: Uint8Array;
  method: string;
  pathAndQuery: string;
  body: string;
  now?: number;
}): Record<string, string> {
  const ts = String(opts.now ?? Date.now());
  const nonce = b64(crypto.getRandomValues(new Uint8Array(16)));
  const signature = sig.sign(canonicalRequest(opts.account, opts.role, opts.method, opts.pathAndQuery, ts, nonce, opts.body), opts.secretKey);
  return {
    [AUTH_HEADERS.account]: opts.account,
    [AUTH_HEADERS.key]: opts.role,
    [AUTH_HEADERS.ts]: ts,
    [AUTH_HEADERS.nonce]: nonce,
    [AUTH_HEADERS.sig]: b64(signature),
  };
}
