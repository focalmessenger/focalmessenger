// Client-side handle pinning against a stub server (no database or chain needed).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadKeystore, newKeystore, saveKeystore } from "../../src/client/keystore";
import { HandleChangedError, FocalMessengerClient, serverKey } from "../../src/client/sdk";

const A = "0x" + "a".repeat(40);
const B = "0x" + "b".repeat(40);
const C = "0x" + "c".repeat(40);
let mapping: Record<string, unknown> = {};
let lookups = 0;
let server: ReturnType<typeof Bun.serve>;
let url = "";
let home = "";
const prevHome = process.env.FOCALMESSENGER_HOME;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const m = new URL(req.url).pathname.match(/^\/handles\/([a-z0-9-]+)$/);
      if (!m) return Response.json({ error: "not_found" }, { status: 404 });
      lookups++;
      return Response.json({ address: mapping[m[1]], handle: m[1] });
    },
  });
  url = `http://localhost:${server.port}`;
  home = mkdtempSync(join(tmpdir(), "m402-pins-"));
  process.env.FOCALMESSENGER_HOME = home;
});
afterAll(() => {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
  if (prevHome === undefined) delete process.env.FOCALMESSENGER_HOME;
  else process.env.FOCALMESSENGER_HOME = prevHome;
});

const fresh = (ks = newKeystore("pins", url)) => new FocalMessengerClient(ks, { persist: false });
const thrown = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e);

describe("handle pinning", () => {
  test("pins on first use and keeps answering from the pin", async () => {
    mapping = { alice: A };
    const c = fresh();
    expect(await c.resolve("@alice")).toBe(A);
    expect(c.pinnedAddress("alice")).toBe(A);
    expect(await c.resolve("ALICE")).toBe(A);
  });

  test("refuses a change, and accepts only the exact new address", async () => {
    mapping = { bob: A };
    const ks = newKeystore("pins", url);
    await fresh(ks).resolve("@bob");
    mapping = { bob: B };
    const c = fresh(ks);
    const err = await thrown(c.resolve("@bob"));
    expect(err).toBeInstanceOf(HandleChangedError);
    expect(err).toMatchObject({ handle: "bob", pinnedAddress: A, newAddress: B });
    expect(await thrown(c.resolve("@bob", { acceptNewAddress: C }))).toBeInstanceOf(HandleChangedError);
    // The new address can't be used directly to skip the pin...
    expect(await thrown(c.resolve(B))).toBeInstanceOf(HandleChangedError);
    // ...until it's accepted.
    expect(await c.resolve("@bob", { acceptNewAddress: B.toUpperCase().replace("0X", "0x") })).toBe(B);
    expect(c.pinnedAddress("bob")).toBe(B);
    expect(await c.resolve(B)).toBe(B);
  });

  test("accepting re-checks the server instead of trusting the cache", async () => {
    mapping = { carol: A };
    const ks = newKeystore("pins", url);
    await fresh(ks).resolve("@carol");
    mapping = { carol: B };
    const c = fresh(ks);
    await thrown(c.resolve("@carol"));
    // The server flips again before the person's accept arrives: B is no longer what it says.
    mapping = { carol: C };
    const before = lookups;
    const err = await thrown(c.resolve("@carol", { acceptNewAddress: B }));
    expect(lookups).toBe(before + 1);
    expect(err).toMatchObject({ pinnedAddress: A, newAddress: C });
    expect(c.pinnedAddress("carol")).toBe(A);
  });

  test("rejects a server answer that isn't an address", async () => {
    mapping = { dave: "../accounts/x" };
    expect(String(await thrown(fresh().resolve("@dave")))).toContain("invalid address");
    mapping = { dave: undefined };
    expect(String(await thrown(fresh().resolve("@dave")))).toContain("invalid address");
  });

  test("pins are per server, with the URL normalized", () => {
    expect(serverKey("https://Host.example/")).toBe("https://host.example");
    expect(serverKey("https://host.example:443//")).toBe("https://host.example");
    expect(serverKey("http://host.example/api/")).toBe("http://host.example/api");
    mapping = {};
    const ks = newKeystore("pins", url);
    ks.handlePins = { [serverKey(url)]: { erin: A }, "https://other.example": { frank: B } };
    const c = new FocalMessengerClient(ks, { persist: false, server: url + "/" });
    expect(c.pinnedAddress("erin")).toBe(A);
    expect(c.pinnedAddress("frank")).toBeNull();
  });

  test("production is one server at both its addresses, so pins made at the first still count", async () => {
    const first = "https://sc-focalmessenger-production.onrender.com";
    for (const u of [first, "https://focalmessenger.com", "https://FocalMessenger.com/", "https://www.focalmessenger.com"]) expect(serverKey(u)).toBe(first);
    for (const u of ["http://focalmessenger.com", "https://focalmessenger.com.example", "https://staging.focalmessenger.com", "https://sc-focalmessenger-staging.onrender.com"]) expect(serverKey(u)).not.toBe(first);
    const ks = newKeystore("moved", first);
    ks.handlePins = { [first]: { erin: A } };
    expect(new FocalMessengerClient(ks, { persist: false, server: "https://focalmessenger.com" }).pinnedAddress("erin")).toBe(A);
  });

  test("lookupHandle shows the pin without changing it", async () => {
    mapping = { gina: A };
    const c = fresh();
    expect((await c.lookupHandle("@gina")).pinnedAddress).toBeNull();
    await c.resolve("@gina");
    mapping = { gina: B };
    const p = await c.lookupHandle("gina");
    expect(p.address).toBe(B);
    expect(p.pinnedAddress).toBe(A);
  });

  test("saving keeps pins another process wrote, and never saves a server override", async () => {
    const ks = newKeystore("shared", url);
    saveKeystore(ks);
    const one = new FocalMessengerClient(loadKeystore("shared"), { server: url + "//" });
    const two = new FocalMessengerClient(loadKeystore("shared"));
    mapping = { hal: A, ivy: B };
    await one.resolve("@hal");
    await two.resolve("@ivy");
    const disk = loadKeystore("shared");
    expect(disk.handlePins?.[serverKey(url)]).toEqual({ hal: A, ivy: B });
    expect(disk.server).toBe(url);
  });
});
