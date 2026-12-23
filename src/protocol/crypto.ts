// Post-quantum primitives (CNSA 2.0): ML-DSA-87 signatures, ML-KEM-1024 + ECDH
// P-384 hybrid KEM, HKDF-SHA-384 and AES-256-GCM. All from audited-by-author
// @noble libraries; the server only ever verifies, it never holds secret keys.
import { gcm } from "@noble/ciphers/aes.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha384 } from "@noble/hashes/sha2.js";
import { ml_kem1024_p384 } from "@noble/post-quantum/hybrid.js";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { concatBytes, utf8ToBytes } from "./bytes";

export interface KeyPair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export const sig = {
  keygen: (): KeyPair => ml_dsa87.keygen(),
  /** The key pair for a 32-byte seed: same seed, same keys. */
  keygenFrom: (seed: Uint8Array): KeyPair => ml_dsa87.keygen(seed),
  sign: (msg: Uint8Array, secretKey: Uint8Array): Uint8Array => ml_dsa87.sign(msg, secretKey),
  verify: (signature: Uint8Array, msg: Uint8Array, publicKey: Uint8Array): boolean => {
    try {
      return ml_dsa87.verify(signature, msg, publicKey);
    } catch {
      return false;
    }
  },
  publicKeyBytes: 2592,
  signatureBytes: 4627,
};

export const kem = {
  keygen: (): KeyPair => ml_kem1024_p384.keygen(),
  /** The key pair for a 32-byte seed (which is also its secret key): same seed, same keys. */
  keygenFrom: (seed: Uint8Array): KeyPair => ml_kem1024_p384.keygen(seed),
  encapsulate: (publicKey: Uint8Array) => ml_kem1024_p384.encapsulate(publicKey),
  decapsulate: (cipherText: Uint8Array, secretKey: Uint8Array) => ml_kem1024_p384.decapsulate(cipherText, secretKey),
  publicKeyBytes: ml_kem1024_p384.lengths.publicKey as number,
  cipherTextBytes: ml_kem1024_p384.lengths.cipherText as number,
};

/** HKDF-SHA-384 over the hybrid shared secret, bound to the KEM ciphertext and recipient key. */
export function deriveMessageKey(sharedSecret: Uint8Array, kemCipherText: Uint8Array, recipientKemPub: Uint8Array): Uint8Array {
  const info = concatBytes(utf8ToBytes("focalmessenger envelope v1"), sha384(kemCipherText), sha384(recipientKemPub));
  return hkdf(sha384, sharedSecret, undefined, info, 32);
}

export function aesEncrypt(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Uint8Array {
  return gcm(key, nonce, aad).encrypt(plaintext);
}

export function aesDecrypt(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array): Uint8Array {
  return gcm(key, nonce, aad).decrypt(ciphertext);
}
