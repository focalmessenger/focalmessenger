// Memory-hard proof of work for free signups: find a nonce so that
// argon2id(bindingHash || nonce) has `difficulty` leading zero bits.
// Bound to the binding hash, so a solution can't be reused for other keys.
import { argon2id } from "@noble/hashes/argon2.js";
import { POW_SALT } from "./constants";

/** argon2id cost: 8 MiB, about 40 ms per try in JS. Published on /docs/protocol. */
export const POW_PARAMS = { t: 1, m: 8192, p: 1, dkLen: 32 } as const;

function leadingZeroBits(h: Uint8Array): number {
  let n = 0;
  for (const byte of h) {
    if (byte === 0) {
      n += 8;
      continue;
    }
    return n + Math.clz32(byte) - 24;
  }
  return n;
}

export function powHash(input: string, nonce: number): Uint8Array {
  return argon2id(`${input}:${nonce}`, POW_SALT, POW_PARAMS);
}

export function checkPow(input: string, nonce: number, difficulty: number): boolean {
  if (difficulty <= 0) return true;
  if (!Number.isSafeInteger(nonce) || nonce < 0) return false;
  return leadingZeroBits(powHash(input, nonce)) >= difficulty;
}

export function solvePow(input: string, difficulty: number): number {
  if (difficulty <= 0) return 0;
  for (let nonce = 0; ; nonce++) {
    if (leadingZeroBits(powHash(input, nonce)) >= difficulty) return nonce;
  }
}

/** Hand the thread back. Not a timer where there is a choice: a background tab slows timers to one a second. */
function yieldToPage(): Promise<void> {
  if (typeof MessageChannel === "undefined") return new Promise((r) => setTimeout(r, 0));
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      ch.port1.close();
      resolve();
    };
    ch.port2.postMessage(0);
  });
}

/**
 * solvePow for a page: the same search, but it hands the thread back between tries so the page
 * can repaint, and reports how many tries it has made. Each try is about 40 ms.
 */
export async function solvePowAsync(input: string, difficulty: number, onProgress?: (tries: number) => void): Promise<number> {
  if (difficulty <= 0) return 0;
  for (let nonce = 0; ; nonce++) {
    if (leadingZeroBits(powHash(input, nonce)) >= difficulty) return nonce;
    onProgress?.(nonce + 1);
    await yieldToPage();
  }
}
