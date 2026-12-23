// Sealed message envelope: hybrid KEM to a one-time prekey (or the long-term
// key), AES-256-GCM, signed by the sender's ML-DSA-87 agent key.
import { b64, concatBytes, lp, unb64, utf8ToBytes } from "./bytes";
import { aesDecrypt, aesEncrypt, deriveMessageKey, kem, sig } from "./crypto";
import { ENVELOPE_VERSION, LIMITS } from "./constants";

export interface Envelope {
  v: number;
  sender: string;
  recipient: string;
  prekeyId: number | null;
  kemCt: string;
  nonce: string;
  ct: string;
  /** ML-DSA-87 signature by the sender's agent key. Absent only on legacy walletless sends. */
  sig?: string;
}

export interface Plaintext {
  from: string;
  to: string;
  ts: number;
  body: string;
  /** Present when the sender has no Focal Messenger keys (legacy walletless sends). */
  unsigned?: boolean;
  /**
   * Present when the server sealed the message from plain text it received (the
   * legacy plain-text route, since removed), so it was not end-to-end encrypted: the server and the
   * sender's agent platform saw the text in transit.
   */
  serverSealed?: boolean;
}

/** First part of the bytes an envelope signature covers. Published on /docs/protocol. */
export const ENVELOPE_SIGNING_LABEL = "focalmessenger-env-v1";

export function envelopeSigningBytes(e: Omit<Envelope, "sig">): Uint8Array {
  return lp(
    ENVELOPE_SIGNING_LABEL,
    String(e.v),
    e.sender.toLowerCase(),
    e.recipient.toLowerCase(),
    e.prekeyId === null ? "lt" : String(e.prekeyId),
    unb64(e.kemCt),
    unb64(e.nonce),
    unb64(e.ct),
  );
}

function aad(sender: string, recipient: string, prekeyId: number | null): Uint8Array {
  return utf8ToBytes(`m402|${sender.toLowerCase()}|${recipient.toLowerCase()}|${prekeyId ?? "lt"}`);
}

export function seal(opts: {
  sender: string;
  recipient: string;
  recipientKemPub: Uint8Array;
  prekeyId: number | null;
  body: string;
  senderAgentSecret?: Uint8Array;
  serverSealed?: boolean;
}): Envelope {
  // The server can't see inside a message, so the sender's client is what refuses an empty one.
  if (opts.body.trim().length === 0) throw new Error("message body is empty");
  // Characters as people count them (code points), checked before encrypting.
  if ([...opts.body].length > LIMITS.maxMessageChars) throw new Error(`message body exceeds ${LIMITS.maxMessageChars} characters`);
  const bodyBytes = utf8ToBytes(opts.body);
  if (bodyBytes.length > LIMITS.maxPayloadBytes) throw new Error(`message body exceeds ${LIMITS.maxPayloadBytes} bytes`);
  const { cipherText, sharedSecret } = kem.encapsulate(opts.recipientKemPub);
  const key = deriveMessageKey(sharedSecret, cipherText, opts.recipientKemPub);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const pt: Plaintext = {
    from: opts.sender.toLowerCase(),
    to: opts.recipient.toLowerCase(),
    ts: Date.now(),
    body: opts.body,
    ...(opts.senderAgentSecret ? {} : { unsigned: true }),
    ...(opts.serverSealed ? { serverSealed: true } : {}),
  };
  const ct = aesEncrypt(key, nonce, utf8ToBytes(JSON.stringify(pt)), aad(opts.sender, opts.recipient, opts.prekeyId));
  const unsigned: Omit<Envelope, "sig"> = {
    v: ENVELOPE_VERSION,
    sender: opts.sender.toLowerCase(),
    recipient: opts.recipient.toLowerCase(),
    prekeyId: opts.prekeyId,
    kemCt: b64(cipherText),
    nonce: b64(nonce),
    ct: b64(ct),
  };
  if (!opts.senderAgentSecret) return unsigned;
  return { ...unsigned, sig: b64(sig.sign(envelopeSigningBytes(unsigned), opts.senderAgentSecret)) };
}

export function verifyEnvelopeSignature(e: Envelope, senderAgentPub: Uint8Array): boolean {
  if (!e.sig) return false;
  const { sig: s, ...rest } = e;
  return sig.verify(unb64(s), envelopeSigningBytes(rest), senderAgentPub);
}

const ENVELOPE_FIELDS = new Set(["v", "sender", "recipient", "prekeyId", "kemCt", "nonce", "ct", "sig"]);

/** Structural checks the server can do without any keys. Returns an error string or null. */
export function checkEnvelopeShape(e: unknown): string | null {
  if (!e || typeof e !== "object") return "envelope must be an object";
  const x = e as Record<string, unknown>;
  // The whole object is stored, and only these fields have a size limit (or are signed).
  const extra = Object.keys(x).find((k) => !ENVELOPE_FIELDS.has(k));
  if (extra !== undefined) return "envelope has a field it shouldn't";
  if (x.v !== ENVELOPE_VERSION) return "unsupported envelope version";
  for (const k of ["sender", "recipient", "kemCt", "nonce", "ct"]) {
    if (typeof x[k] !== "string") return `envelope.${k} must be a string`;
  }
  if (x.prekeyId !== null && !(Number.isInteger(x.prekeyId) && (x.prekeyId as number) >= 0)) return "envelope.prekeyId invalid";
  if (x.sig !== undefined && typeof x.sig !== "string") return "envelope.sig must be a string";
  try {
    const kemCt = unb64(x.kemCt as string);
    const nonce = unb64(x.nonce as string);
    const ct = unb64(x.ct as string);
    const s = x.sig ? unb64(x.sig as string) : new Uint8Array();
    // One spelling each: the decoder ignores whatever follows a "=", and the text is stored as sent.
    if (b64(kemCt) !== x.kemCt || b64(nonce) !== x.nonce || b64(ct) !== x.ct || (x.sig && b64(s) !== x.sig)) return "envelope fields must be base64url without padding";
    if (kemCt.length !== kem.cipherTextBytes) return "envelope.kemCt has wrong length";
    if (nonce.length !== 12) return "envelope.nonce has wrong length";
    if (ct.length > LIMITS.maxCiphertextBytes) return "message too large";
    if (x.sig && s.length !== sig.signatureBytes) return "envelope.sig has wrong length";
    if (kemCt.length + nonce.length + ct.length + s.length + 256 > LIMITS.maxEnvelopeBytes) return "envelope too large";
  } catch {
    return "envelope fields must be base64url";
  }
  return null;
}

export function open(e: Envelope, kemSecret: Uint8Array, recipientKemPub: Uint8Array): Plaintext {
  const kemCt = unb64(e.kemCt);
  const shared = kem.decapsulate(kemCt, kemSecret);
  const key = deriveMessageKey(shared, kemCt, recipientKemPub);
  const pt = aesDecrypt(key, unb64(e.nonce), unb64(e.ct), aad(e.sender, e.recipient, e.prekeyId));
  const parsed = JSON.parse(new TextDecoder().decode(pt)) as Plaintext;
  if (parsed.from !== e.sender.toLowerCase() || parsed.to !== e.recipient.toLowerCase()) {
    throw new Error("envelope header does not match sealed sender/recipient");
  }
  return parsed;
}

export function signPrekey(prekeyId: number, publicKey: Uint8Array, agentSecret: Uint8Array): Uint8Array {
  return sig.sign(lp("focalmessenger-prekey-v1", String(prekeyId), publicKey), agentSecret);
}

export function verifyPrekey(prekeyId: number, publicKey: Uint8Array, signature: Uint8Array, agentPub: Uint8Array): boolean {
  return sig.verify(signature, lp("focalmessenger-prekey-v1", String(prekeyId), publicKey), agentPub);
}

export { concatBytes };
