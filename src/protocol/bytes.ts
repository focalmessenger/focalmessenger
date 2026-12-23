// Byte helpers shared by client and server.
import { sha384 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

export { bytesToHex, concatBytes, hexToBytes, utf8ToBytes };

// No Buffer here: this file also runs in a browser (the web client).
export function b64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function unb64(s: string): Uint8Array {
  // Lenient exactly as Buffer's decoder was: it stops at the first "=", and characters outside
  // the alphabet are dropped.
  const pad = s.indexOf("=");
  const clean = (pad < 0 ? s : s.slice(0, pad)).replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/]/g, "");
  // A lone leftover character carries no whole byte.
  const whole = clean.length % 4 === 1 ? clean.slice(0, -1) : clean;
  const bin = atob(whole + "=".repeat((4 - (whole.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function sha384Hex(data: Uint8Array | string): string {
  return bytesToHex(sha384(typeof data === "string" ? utf8ToBytes(data) : data));
}

/** Length-prefixed concatenation so field boundaries can't be shifted. */
export function lp(...parts: (Uint8Array | string)[]): Uint8Array {
  const out: Uint8Array[] = [];
  for (const p of parts) {
    const b = typeof p === "string" ? utf8ToBytes(p) : p;
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, b.length);
    out.push(len, b);
  }
  return concatBytes(...out);
}

export function randomHex(n: number): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(n)));
}
