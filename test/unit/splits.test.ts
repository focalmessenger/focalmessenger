import { describe, expect, test } from "bun:test";
import { getContractAddress } from "viem";
import { MAX_CUT_BPS, predictSplit, splitImplementation, splitParams, splitSettingsProblem } from "../../src/protocol/splits";

const factory = "0x8E8eB0cC6AE34A38B67D5Cf91ACa38f60bc3Ecf4"; // 0xSplits PushSplitFactoryV2.2 on Base
const alice = "0x1111111111111111111111111111111111111111";
const bob = "0x2222222222222222222222222222222222222222";
const operator = "0x3333333333333333333333333333333333333333";

describe("0xSplits split params and addresses", () => {
  test("splitParams: recipient 10000 units, operator cutBps on top, no incentive", () => {
    expect(splitParams(alice, operator, 100)).toEqual({
      recipients: [alice, operator],
      allocations: [10_000n, 100n],
      totalAllocation: 10_100n,
      distributionIncentive: 0,
    });
  });

  test("splitImplementation is the factory's first CREATE (nonce 1)", () => {
    expect(splitImplementation(factory)).toBe(getContractAddress({ from: factory, nonce: 1n }));
  });

  test("predictSplit is deterministic and depends on recipient, operator, cut and factory", () => {
    const a = predictSplit(factory, alice, operator, 100);
    expect(a).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(predictSplit(factory, alice.toUpperCase().replace("0X", "0x"), operator, 100)).toBe(a);
    const others = [
      predictSplit(factory, bob, operator, 100),
      predictSplit(factory, alice, bob, 100),
      predictSplit(factory, alice, operator, 200),
      predictSplit(operator, alice, operator, 100),
    ];
    expect(new Set([a, ...others]).size).toBe(5);
  });
});

describe("splitSettingsProblem (what a client will pin)", () => {
  test("accepts 0xSplits' factory on Base Sepolia and Base, and any factory on the local chain", () => {
    expect(splitSettingsProblem("eip155:84532", factory, 100)).toBeNull();
    expect(splitSettingsProblem("eip155:8453", factory.toLowerCase(), 100)).toBeNull();
    expect(splitSettingsProblem("eip155:31337", operator, 100)).toBeNull();
  });

  test("refuses another factory, an unknown network, or an outsized or fractional cut", () => {
    expect(splitSettingsProblem("eip155:84532", operator, 100)).toContain("not 0xSplits");
    expect(splitSettingsProblem("eip155:1", factory, 100)).toContain("unknown network");
    expect(splitSettingsProblem("eip155:31337", factory, MAX_CUT_BPS + 1)).toContain("operator cut");
    expect(splitSettingsProblem("eip155:31337", factory, 1.5)).toContain("operator cut");
    expect(splitSettingsProblem("eip155:31337", factory, -1)).toContain("operator cut");
  });
});
