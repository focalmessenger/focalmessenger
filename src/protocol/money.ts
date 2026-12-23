// All amounts are integer micro-USDC (1 USDC = 1_000_000), matching USDC's 6 decimals.
export const MICRO = 1_000_000;

export const usd = (dollars: number): number => Math.round(dollars * MICRO);

export const formatUsd = (micro: number): string => {
  const s = (micro / MICRO).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  const [whole, frac = ""] = s.split(".");
  return `$${whole}.${frac.padEnd(2, "0")}`;
};

/**
 * Sender's total for a paid message: the price plus the operator cut on top. The 0xSplits
 * split pays floor(total * 10000 / (10000 + cut)) to the recipient and
 * floor(total * cut / (10000 + cut)) to the operator, which is exactly the price and the
 * fee when the price is a multiple of priceStep(cut) (settings enforce that).
 */
/** Prices must be whole multiples of this (micro-USDC) so the split pays them exactly: $0.0001 at a 1% cut. */
export function priceStep(cutBps: number): number {
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  return cutBps > 0 ? 10_000 / gcd(cutBps, 10_000) : 1;
}

export function withOperatorCut(price: number, cutBps: number): { total: number; operatorFee: number } {
  const operatorFee = Math.floor((price * cutBps) / 10_000);
  return { total: price + operatorFee, operatorFee };
}
