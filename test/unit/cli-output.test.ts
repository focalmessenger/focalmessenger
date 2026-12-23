import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { costLine, sendHeadline } from "../../src/client/cli";

describe("CLI send output", () => {
  test("a paid send shows the on-chain part and the part from credits", () => {
    expect(costLine({ paid: true, total: 252_500, creditFee: 2_500, totalCost: 255_000 })).toBe("$0.255 ($0.2525 USDC on-chain via x402 + $0.0025 from credits)");
    expect(costLine({ paid: true, total: 505_000, creditFee: 0, totalCost: 505_000 })).toBe("$0.505 USDC on-chain via x402");
    // An older server without totalCost: add it up.
    expect(costLine({ paid: true, total: 252_500, creditFee: 2_500 })).toContain("$0.255 (");
  });

  test("a credit send shows credits", () => {
    expect(costLine({ paid: false, cost: 1_000 })).toBe("$0.001 from credits");
    expect(costLine({ paid: false })).toBe("$0.00 from credits");
  });

  test("a retried message id never reads as a new charge", () => {
    expect(costLine({ paid: true, total: 252_500, duplicate: true })).toContain("nothing new");
    expect(sendHeadline({ duplicate: true })).toBe("already sent");
    // The first attempt's payment is still open: don't claim an outcome.
    expect(costLine({ paid: true, duplicate: true, status: "pending" })).toContain("not known yet");
    expect(sendHeadline({ duplicate: true, status: "pending" })).toBe("already sent, still settling:");
    expect(sendHeadline({ status: "pending" })).toBe("sent (payment still being recorded)");
    expect(sendHeadline({})).toBe("sent");
  });
});

describe("options", () => {
  const run = (...args: string[]) => {
    const r = Bun.spawnSync(["bun", "src/client/bin.ts", ...args], { cwd: join(import.meta.dir, "..", ".."), env: { ...process.env, FOCALMESSENGER_HOME: "/nonexistent" } });
    return { code: r.exitCode, err: r.stderr.toString() };
  };

  test("a mistyped spending limit is refused, not ignored", () => {
    const r = run("send", "@alice", "hi", "--mx", "0.10");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("unknown option --mx");
  });

  test("an empty amount is refused, not read as $0 or as none", () => {
    for (const empty of ["", " ", "$"]) expect(run("refund", "some-id", "--amount", empty).err).toContain("--amount must be a dollar amount");
    expect(run("settings", "--bio", "x", "--spend-cap", "").err).toContain("--spend-cap must be a dollar amount");
  });

  test("--to is only for refund", () => {
    expect(run("send", "@alice", "hi", "--to", "@bob").err).toContain("send doesn't take --to");
    expect(run("refund", "some-id", "--to", "0x1").err).not.toContain("doesn't take --to");
  });

  test("--max is refused where it would do nothing", () => {
    for (const args of [["refund", "some-id"], ["card", "1"], ["quote", "@alice"], ["join"]]) {
      const r = run(...args, "--max", "1");
      expect(r.code, args[0]).not.toBe(0);
      expect(r.err).toContain(`${args[0]} doesn't take --max`);
    }
    for (const cmd of ["send", "feedback", "activate", "topup"]) expect(run(cmd, "1", "x", "--max", "1").err, cmd).not.toContain("doesn't take --max");
  });
});
