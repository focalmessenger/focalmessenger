import { describe, expect, test } from "bun:test";
import { PRICES } from "../../src/protocol/constants";
import { formatUsd, priceStep, usd, withOperatorCut } from "../../src/protocol/money";

describe("money", () => {
  test("usd converts to integer micro-USDC", () => {
    expect(usd(0.5)).toBe(500_000);
    expect(usd(0.001)).toBe(1_000);
    expect(usd(0.1)).toBe(100_000);
  });

  test("withOperatorCut: $0.50 at 1% → total 505000, fee 5000", () => {
    expect(withOperatorCut(500_000, 100)).toEqual({ total: 505_000, operatorFee: 5_000 });
  });

  test("withOperatorCut: two-hop default $0.05 → 50500", () => {
    expect(withOperatorCut(PRICES.defaultTwoHop, 100)).toEqual({ total: 50_500, operatorFee: 500 });
  });

  test("withOperatorCut rounds the fee down", () => {
    expect(withOperatorCut(123_457, 100)).toEqual({ total: 124_691, operatorFee: 1_234 });
    expect(withOperatorCut(1, 100)).toEqual({ total: 1, operatorFee: 0 });
    expect(withOperatorCut(500_000, 0)).toEqual({ total: 500_000, operatorFee: 0 });
  });

  test("priceStep: prices in whole steps split exactly into price and fee", () => {
    expect(priceStep(100)).toBe(100);
    expect(priceStep(250)).toBe(40);
    expect(priceStep(0)).toBe(1);
    expect(priceStep(3)).toBe(10_000);
    // What the 0xSplits split pays out of a stepped price's total, at 1%:
    for (const price of [100, 123_400, 500_000, PRICES.minTwoHop]) {
      const { total, operatorFee } = withOperatorCut(price, 100);
      expect(Math.floor((total * 10_000) / 10_100)).toBe(price);
      expect(Math.floor((total * 100) / 10_100)).toBe(operatorFee);
    }
  });

  test("formatUsd", () => {
    expect(formatUsd(500_000)).toBe("$0.50");
    expect(formatUsd(1_000)).toBe("$0.001");
    expect(formatUsd(50_000_000)).toBe("$50.00");
  });

  test("default prices", () => {
    expect(PRICES).toMatchObject({
      activation: 1_000_000,
      signupFee: 100_000,
      networkFee: 1_000,
      minTopup: 1_000_000,
      creditCap: 100_000_000,
      baseRailFee: 1_000,
      defaultStranger: 500_000,
      minStranger: 100_000,
      defaultTwoHop: 50_000,
      defaultDailySpendCap: 5_000_000,
    });
  });
});
