import { afterEach, describe, expect, test } from "bun:test";
import { newKeystore } from "../../src/client/keystore";
import { isEdgeError, OutageBackoff, ServerDownError } from "../../src/client/outage";
import { ApiError, FocalMessengerClient } from "../../src/client/sdk";

const edgePage = () => new Response("<html>".padEnd(223_000, "x"), { status: 502, headers: { "content-type": "text/html" } });

test("isEdgeError tells the host's page from our own errors", () => {
  expect(isEdgeError(edgePage())).toBe(true);
  expect(isEdgeError(new Response("", { status: 503 }))).toBe(true);
  expect(isEdgeError(Response.json({ error: "payment_pending" }, { status: 502 }))).toBe(false);
  expect(isEdgeError(Response.json({ error: "internal_error" }, { status: 500 }))).toBe(false);
  expect(isEdgeError(new Response("ok"))).toBe(false);
});

describe("OutageBackoff", () => {
  test("doubles up to the longest wait, and starts over after a success", () => {
    const b = new OutageBackoff(1_000, 5_000, () => 1);
    const waits = [0, 1, 2, 3, 4].map(() => (b.failed(0, 0), b.remaining(0)));
    expect(waits).toEqual([1_000, 2_000, 4_000, 5_000, 5_000]);
    expect(b.remaining(4_000)).toBe(1_000);
    expect(b.remaining(9_000)).toBe(0);
    b.ok();
    expect(b.remaining(0)).toBe(0);
    b.failed(0, 0);
    expect(b.remaining(0)).toBe(1_000);
  });

  test("half of each wait is random", () => {
    const wait = (r: number) => {
      const b = new OutageBackoff(1_000, 5_000, () => r);
      b.failed(0, 0);
      return b.remaining(0);
    };
    expect([wait(0), wait(0.5), wait(1)]).toEqual([500, 750, 1_000]);
  });

  test("requests that were in flight together count as one failure", () => {
    const b = new OutageBackoff(1_000, 60_000, () => 1);
    b.failed(0, 100);
    b.failed(50, 110);
    expect(b.remaining(100)).toBe(1_000);
    b.failed(1_200, 1_300);
    expect(b.remaining(1_300)).toBe(2_000);
  });
});

test("ServerDownError carries the wait and any warning, in its text and as JSON", () => {
  const err = new ServerDownError(true, 1_500, 502);
  expect(err).toMatchObject({ code: "server_down", retryAfter: 2, sent: true });
  expect(err.message).toContain("(HTTP 502). Wait at least 2 s");
  expect(JSON.parse(JSON.stringify(err))).toEqual({ error: "server_down", retryAfter: 2, message: err.message });
  expect(err.warn("Check first.").message).toEndWith(" Check first.");
  expect(JSON.parse(JSON.stringify(err)).warning).toBe("Check first.");
  expect(new ServerDownError(false, 0).message).toContain("wasn't asked again. Wait 1 s");
});

describe("the client during an outage", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => void (globalThis.fetch = realFetch));

  test("stops asking after an error page, and passes our own errors on as before", async () => {
    let asked = 0;
    let answer = edgePage;
    globalThis.fetch = (async () => (asked++, answer())) as unknown as typeof fetch;
    const c = new FocalMessengerClient(newKeystore("outage-test", "https://fm.example"), { persist: false });
    const first = await c.call("GET", "/inbox?wait=0").catch((e: unknown) => e);
    expect(first).toBeInstanceOf(ServerDownError);
    expect(first).toMatchObject({ sent: true });
    for (let i = 0; i < 20; i++) expect(await c.call("GET", "/inbox?wait=0").catch((e: unknown) => e)).toMatchObject({ sent: false });
    expect(asked).toBe(1);

    const other = new FocalMessengerClient(newKeystore("outage-test-2", "https://fm.example"), { persist: false });
    answer = () => Response.json({ error: "payment_pending", message: "wait" }, { status: 502 });
    for (let i = 0; i < 2; i++) expect(await other.call("GET", "/x").catch((e: unknown) => e)).toBeInstanceOf(ApiError);
    expect(asked).toBe(3);
  });

  test("a held retry of a send keeps pointing at the id it was given", async () => {
    globalThis.fetch = (async () => edgePage()) as unknown as typeof fetch;
    const c = new FocalMessengerClient(newKeystore("outage-test-3", "https://fm.example"), { persist: false });
    const send = (messageId?: string) => c.send(`0x${"a".repeat(40)}`, "hi", { messageId }).catch((e: unknown) => e as ServerDownError);
    expect(((await send()) as ServerDownError).warning).toBeUndefined();
    const id = crypto.randomUUID();
    expect(await send(id)).toMatchObject({ sent: false, warning: `If you tried to send this before, keep using message id ${id}.` });
  });
});
