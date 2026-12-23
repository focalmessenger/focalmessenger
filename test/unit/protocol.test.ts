import { describe, expect, test } from "bun:test";
import { AUTH_HEADERS, canonicalRequest, signRequest } from "../../src/protocol/auth";
import { b64, sha384Hex, unb64 } from "../../src/protocol/bytes";
import { LIMITS } from "../../src/protocol/constants";
import { kem, sig } from "../../src/protocol/crypto";
import { checkEnvelopeShape, open, seal, signPrekey, verifyEnvelopeSignature, verifyPrekey, type Envelope } from "../../src/protocol/envelope";
import { checkPow, solvePow } from "../../src/protocol/pow";

const alice = "0x1111111111111111111111111111111111111111";
const bob = "0x2222222222222222222222222222222222222222";

const senderKeys = sig.keygen();
const otherKeys = sig.keygen();
const bobKem = kem.keygen();

function sealed(body = "hello bob", prekeyId: number | null = null): Envelope {
  return seal({ sender: alice, recipient: bob, recipientKemPub: bobKem.publicKey, prekeyId, body, senderAgentSecret: senderKeys.secretKey });
}

function flipFirstBit(s: string): string {
  const bytes = unb64(s);
  bytes[0] ^= 1;
  return b64(bytes);
}

describe("envelope", () => {
  test("seal/open roundtrip with a signature that verifies", () => {
    const e = sealed("hi there", 7);
    expect(e.prekeyId).toBe(7);
    expect(checkEnvelopeShape(e)).toBeNull();
    expect(verifyEnvelopeSignature(e, senderKeys.publicKey)).toBe(true);
    const pt = open(e, bobKem.secretKey, bobKem.publicKey);
    expect(pt.body).toBe("hi there");
    expect(pt.from).toBe(alice);
    expect(pt.to).toBe(bob);
    expect(pt.unsigned).toBeUndefined();
  });

  test("unsigned (walletless) envelopes have no sig and are marked unsigned", () => {
    const e = seal({ sender: alice, recipient: bob, recipientKemPub: bobKem.publicKey, prekeyId: null, body: "one-shot" });
    expect(e.sig).toBeUndefined();
    expect(verifyEnvelopeSignature(e, senderKeys.publicKey)).toBe(false);
    expect(open(e, bobKem.secretKey, bobKem.publicKey).unsigned).toBe(true);
  });

  test("server-sealed envelopes carry serverSealed inside the ciphertext; others don't", () => {
    const e = seal({ sender: alice, recipient: bob, recipientKemPub: bobKem.publicKey, prekeyId: null, body: "plain in", serverSealed: true });
    const pt = open(e, bobKem.secretKey, bobKem.publicKey);
    expect(pt).toMatchObject({ body: "plain in", unsigned: true, serverSealed: true });
    expect(open(sealed(), bobKem.secretKey, bobKem.publicKey).serverSealed).toBeUndefined();
  });

  test("a flipped bit in ct fails decryption and the signature", () => {
    const e = sealed();
    const tampered = { ...e, ct: flipFirstBit(e.ct) };
    expect(() => open(tampered, bobKem.secretKey, bobKem.publicKey)).toThrow();
    expect(verifyEnvelopeSignature(tampered, senderKeys.publicKey)).toBe(false);
  });

  test("a wrong sender key fails verification", () => {
    expect(verifyEnvelopeSignature(sealed(), otherKeys.publicKey)).toBe(false);
  });

  test("changing the header sender or prekey id breaks the AEAD binding", () => {
    const e = sealed("x", 3);
    expect(() => open({ ...e, sender: "0x3333333333333333333333333333333333333333" }, bobKem.secretKey, bobKem.publicKey)).toThrow();
    expect(() => open({ ...e, prekeyId: 4 }, bobKem.secretKey, bobKem.publicKey)).toThrow();
  });

  test("the wrong recipient key can't open it", () => {
    const eve = kem.keygen();
    expect(() => open(sealed(), eve.secretKey, eve.publicKey)).toThrow();
  });

  test("seal refuses bodies over the payload limit", () => {
    expect(() => sealed("a".repeat(LIMITS.maxMessageChars + 1))).toThrow(/exceeds/);
    // 4,096 four-byte characters (emoji) is the most the byte limits must carry.
    expect(() => sealed("😀".repeat(LIMITS.maxMessageChars))).not.toThrow();
  });
});

describe("checkEnvelopeShape", () => {
  const good = sealed();
  test.each([
    ["not an object", null, "envelope must be an object"],
    ["bad version", { ...good, v: 2 }, "unsupported envelope version"],
    ["missing ct", { ...good, ct: undefined }, "envelope.ct must be a string"],
    ["negative prekey", { ...good, prekeyId: -1 }, "envelope.prekeyId invalid"],
    ["non-string sig", { ...good, sig: 5 }, "envelope.sig must be a string"],
    ["an extra field, which nothing would limit", { ...good, note: "x" }, "envelope has a field it shouldn't"],
    ["text hidden after a valid field", { ...good, sig: `${good.sig}=hidden` }, "envelope fields must be base64url without padding"],
    ["short kemCt", { ...good, kemCt: b64(new Uint8Array(10)) }, "envelope.kemCt has wrong length"],
    ["short nonce", { ...good, nonce: b64(new Uint8Array(8)) }, "envelope.nonce has wrong length"],
    ["oversized ct", { ...good, ct: b64(new Uint8Array(LIMITS.maxCiphertextBytes + 1)) }, "message too large"],
    ["short sig", { ...good, sig: b64(new Uint8Array(100)) }, "envelope.sig has wrong length"],
  ])("%s", (_name, env, err) => {
    expect(checkEnvelopeShape(env)).toBe(err);
  });

  test("max-size ciphertext is accepted", () => {
    expect(checkEnvelopeShape({ ...good, ct: b64(new Uint8Array(LIMITS.maxCiphertextBytes)) })).toBeNull();
  });
});

describe("prekeys", () => {
  test("sign/verify binds id and key", () => {
    const pk = kem.keygen().publicKey;
    const s = signPrekey(5, pk, senderKeys.secretKey);
    expect(verifyPrekey(5, pk, s, senderKeys.publicKey)).toBe(true);
    expect(verifyPrekey(6, pk, s, senderKeys.publicKey)).toBe(false);
    expect(verifyPrekey(5, kem.keygen().publicKey, s, senderKeys.publicKey)).toBe(false);
    expect(verifyPrekey(5, pk, s, otherKeys.publicKey)).toBe(false);
  });
});

describe("request signing", () => {
  const body = JSON.stringify({ amount: 1_000_000 });
  const headers = signRequest({ account: alice, role: "agent", secretKey: senderKeys.secretKey, method: "post", pathAndQuery: "/credits?x=1", body, now: 1_700_000_000_000 });
  const verify = (method: string, path: string, b: string, ts = headers[AUTH_HEADERS.ts]) =>
    sig.verify(unb64(headers[AUTH_HEADERS.sig]), canonicalRequest(alice, "agent", method, path, ts, headers[AUTH_HEADERS.nonce], b), senderKeys.publicKey);

  test("emits all auth headers", () => {
    expect(headers[AUTH_HEADERS.account]).toBe(alice);
    expect(headers[AUTH_HEADERS.key]).toBe("agent");
    expect(headers[AUTH_HEADERS.ts]).toBe("1700000000000");
    expect(unb64(headers[AUTH_HEADERS.nonce]).length).toBe(16);
  });

  test("verifies against the canonical request (method is case-normalised)", () => {
    expect(verify("POST", "/credits?x=1", body)).toBe(true);
    expect(verify("post", "/credits?x=1", body)).toBe(true);
  });

  test("any change to path, query, body or timestamp fails", () => {
    expect(verify("PUT", "/credits?x=1", body)).toBe(false);
    expect(verify("POST", "/credits", body)).toBe(false);
    expect(verify("POST", "/credits?x=2", body)).toBe(false);
    expect(verify("POST", "/credits?x=1", body + " ")).toBe(false);
    expect(verify("POST", "/credits?x=1", body, "1700000000001")).toBe(false);
  });

  test("the signature is bound to the account and key role", () => {
    const c = (account: string, role: "agent" | "owner") =>
      canonicalRequest(account, role, "POST", "/credits?x=1", headers[AUTH_HEADERS.ts], headers[AUTH_HEADERS.nonce], body);
    expect(sig.verify(unb64(headers[AUTH_HEADERS.sig]), c(alice, "owner"), senderKeys.publicKey)).toBe(false);
    expect(sig.verify(unb64(headers[AUTH_HEADERS.sig]), c("0x" + "2".repeat(40), "agent"), senderKeys.publicKey)).toBe(false);
  });

  test("field boundaries can't be shifted", () => {
    expect(sha384Hex(canonicalRequest(alice, "agent", "GET", "/ab", "1", "c", ""))).not.toBe(
      sha384Hex(canonicalRequest(alice, "agent", "GET", "/a", "b1", "c", "")),
    );
  });
});

describe("proof of work", () => {
  const input = sha384Hex("pow test input");

  test("difficulty 0 always passes", () => {
    expect(solvePow(input, 0)).toBe(0);
    expect(checkPow(input, 12345, 0)).toBe(true);
  });

  test("solvePow finds the smallest nonce that checkPow accepts", () => {
    const d = 3;
    const nonce = solvePow(input, d);
    expect(checkPow(input, nonce, d)).toBe(true);
    for (let n = 0; n < nonce; n++) expect(checkPow(input, n, d)).toBe(false);
  });

  test("rejects invalid nonces and doesn't transfer to other inputs", () => {
    expect(checkPow(input, -1, 3)).toBe(false);
    expect(checkPow(input, 1.5, 3)).toBe(false);
    expect(checkPow(input, Number.NaN, 3)).toBe(false);
    const nonce = solvePow(input, 4);
    const other = sha384Hex("another input");
    expect(checkPow(other, nonce, 4)).toBe(solvePow(other, 4) === nonce);
  });
});

describe("empty messages", () => {
  test("seal refuses an empty or blank body", async () => {
    const { seal } = await import("../../src/protocol/envelope");
    const args = { sender: "0x" + "1".repeat(40), recipient: "0x" + "2".repeat(40), recipientKemPub: new Uint8Array(1), prekeyId: null };
    for (const body of ["", "   ", "\n\t "]) expect(() => seal({ ...args, body })).toThrow("message body is empty");
  });
});
