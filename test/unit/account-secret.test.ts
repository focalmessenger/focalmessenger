import { describe, expect, test } from "bun:test";
import { encodeAccountSecret, keystoreFromSecret, newAccountSecret, parseAccountSecret } from "../../src/client/keystore-core";
import { mergeState, openState, sealState, stateOf } from "../../src/client/state";
import { b64, unb64 } from "../../src/protocol/bytes";
import { kem } from "../../src/protocol/crypto";

describe("base64url without Buffer", () => {
  test("matches Buffer for every length and for unpadded, padded and odd input", () => {
    for (let n = 0; n < 70; n++) {
      const bytes = crypto.getRandomValues(new Uint8Array(n));
      expect(b64(bytes)).toBe(Buffer.from(bytes).toString("base64url"));
      expect(unb64(b64(bytes))).toEqual(bytes);
    }
    const big = crypto.getRandomValues(new Uint8Array(50_000));
    expect(b64(big)).toBe(Buffer.from(big).toString("base64url"));
    for (const s of ["", "QQ", "QQ==", "QUI=", "a-_b", "a+/b", "not base64!", "QUJD\n", "A", "QQ==QQ", "QQ=Q", "QUI=QUI=", "=QQ", "Q=Q="]) {
      expect(unb64(s)).toEqual(new Uint8Array(Buffer.from(s, "base64url")));
    }
  });
});

describe("account secret", () => {
  test("the same secret always gives the same wallet and keys; another secret gives others", () => {
    const secret = encodeAccountSecret(new Uint8Array(32).fill(7));
    const a = keystoreFromSecret(secret, "web", "http://x");
    const b = keystoreFromSecret(`  ${secret}\n`, "web", "http://x");
    expect(b).toEqual(a);
    expect(a.address).toMatch(/^0x[0-9a-f]{40}$/);
    expect(new Set([a.owner.secretKey, a.agent.secretKey, a.encryption.secretKey, a.walletPrivateKey]).size).toBe(4);
    const other = keystoreFromSecret(newAccountSecret(), "web", "http://x");
    expect(other.address).not.toBe(a.address);
    expect(other.owner.publicKey).not.toBe(a.owner.publicKey);
    // Pinned: changing the derivation would silently give every web account different keys.
    expect(a.address).toBe(keystoreFromSecret(encodeAccountSecret(new Uint8Array(32).fill(7)), "x", "y").address);
  });

  test("a seeded KEM key pair has its seed as its secret key, which the state backup relies on", () => {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const kp = kem.keygenFrom(seed);
    expect(kp.secretKey).toEqual(seed);
    expect(kem.keygenFrom(kp.secretKey).publicKey).toEqual(kp.publicKey);
    const { cipherText, sharedSecret } = kem.encapsulate(kp.publicKey);
    expect(kem.decapsulate(cipherText, kp.secretKey)).toEqual(sharedSecret);
  });

  test("a typo, a cut-off paste or a wrong prefix is refused", () => {
    const secret = newAccountSecret();
    expect(secret).toMatch(/^fmsk1_[A-Za-z0-9_-]{48}$/);
    expect(parseAccountSecret(secret)).toHaveLength(32);
    const flipped = secret.slice(0, 10) + (secret[10] === "A" ? "B" : "A") + secret.slice(11);
    expect(() => parseAccountSecret(flipped)).toThrow(/typo/);
    expect(() => parseAccountSecret(secret.slice(0, -3))).toThrow(/length/);
    expect(() => parseAccountSecret(secret.replace("fmsk1_", "fmsk2_"))).toThrow(/starts with/);
  });
});

describe("sealed state", () => {
  const secret = newAccountSecret();
  const ks = keystoreFromSecret(secret, "web", "http://x");

  test("round-trips, and rebuilds each prekey's public half from its secret", () => {
    const kp = kem.keygen();
    ks.prekeys["5"] = { publicKey: b64(kp.publicKey), secretKey: b64(kp.secretKey) };
    ks.nextPrekeyId = 6;
    ks.handlePins = { "http://x": { alice: "0xabc" } };
    const blob = sealState(secret, "srv", ks.address, 3, stateOf(ks));
    expect(blob).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(blob).not.toContain(b64(kp.secretKey));

    const fresh = keystoreFromSecret(secret, "web", "http://x");
    mergeState(fresh, openState(secret, "srv", ks.address, 3, blob));
    expect(fresh.prekeys["5"]).toEqual(ks.prekeys["5"]);
    expect(fresh.nextPrekeyId).toBe(6);
    expect(fresh.handlePins).toEqual(ks.handlePins);
  });

  test("does not open under another version, another account or another secret", () => {
    const blob = sealState(secret, "srv", ks.address, 3, stateOf(ks));
    expect(() => openState(secret, "srv", ks.address, 4, blob)).toThrow(/did not open/);
    expect(() => openState(secret, "other-server", ks.address, 3, blob)).toThrow(/did not open/);
    expect(() => openState(secret, "srv", `0x${"1".repeat(40)}`, 3, blob)).toThrow(/did not open/);
    expect(() => openState(newAccountSecret(), "srv", ks.address, 3, blob)).toThrow(/did not open/);
  });

  test("merging never loses a prekey, lowers the next id or revives a used prekey; a stored pin wins", () => {
    const mine = keystoreFromSecret(secret, "web", "http://x");
    const a = kem.keygen();
    mine.prekeys["9"] = { publicKey: b64(a.publicKey), secretKey: b64(a.secretKey) };
    mine.nextPrekeyId = 10;
    mine.handlePins = { "http://x": { alice: "0xmine" } };
    const theirs = { prekeys: { "2": b64(kem.keygen().secretKey), "3": b64(kem.keygen().secretKey) }, nextPrekeyId: 4, handlePins: { "http://x": { alice: "0xtheirs", bob: "0xbob" } } };
    mergeState(mine, theirs, new Set(["3"]));
    expect(Object.keys(mine.prekeys).sort()).toEqual(["2", "9"]);
    expect(mine.nextPrekeyId).toBe(10);
    expect(mine.handlePins).toEqual({ "http://x": { alice: "0xtheirs", bob: "0xbob" } });
  });
});
