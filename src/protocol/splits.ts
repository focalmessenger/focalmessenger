// Each recipient's payTo is an immutable 0xSplits V2 push split with two
// recipients: the account (10000 units) and the operator (cutBps units), so of a balance B the
// operator gets floor(B * cut / (10000 + cut)), the cut charged on top of the price. Owner is
// the zero address (nobody can change or pause it) and there's no distributor incentive.
//
// The address is computed here, not asked of the server or an RPC node, so neither can
// redirect payments. It follows 0xSplits' SplitFactoryV2.createSplitDeterministic: a clone of
// the factory's SPLIT_WALLET_IMPLEMENTATION (the first contract the factory created, nonce 1)
// at CREATE2 salt keccak256(abi.encode(split, owner) ++ salt).
import { concat, encodeAbiParameters, getAddress, getContractAddress, keccak256, zeroAddress, zeroHash, type Hex } from "viem";

export interface SplitParams {
  recipients: readonly `0x${string}`[];
  allocations: readonly bigint[];
  totalAllocation: bigint;
  distributionIncentive: number;
}

/** 0xSplits PushSplitFactoryV2.2, deployed by 0xSplits at this address on Base Sepolia and Base. */
export const SPLITS_PUSH_FACTORY_V2_2 = "0x8e8eb0cc6ae34a38b67d5cf91aca38f60bc3ecf4";
/** The only split factory accepted on each public network. The local chain (31337) accepts its own deploy. */
export const KNOWN_SPLIT_FACTORIES: Record<string, string> = {
  "eip155:84532": SPLITS_PUSH_FACTORY_V2_2,
  "eip155:8453": SPLITS_PUSH_FACTORY_V2_2,
};
export const LOCAL_NETWORK = "eip155:31337";
/** Circle's native USDC on each public network: the only token a client will pay in. */
export const USDC: Record<string, `0x${string}`> = {
  "eip155:84532": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  "eip155:8453": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
};
/** Highest operator cut anyone may configure or a client will accept (20%). */
export const MAX_CUT_BPS = 2000;

/**
 * Why a network's split settings can't be trusted, or null if they can. Clients check this
 * before pinning a server's settings, so a hostile server can't name a factory it controls
 * (its implementation could send funds anywhere) or an outsized cut.
 */
export function splitSettingsProblem(network: string, factory: string, cutBps: number): string | null {
  if (!Number.isInteger(cutBps) || cutBps < 0 || cutBps > MAX_CUT_BPS) return `operator cut ${cutBps} bps is not an integer from 0 to ${MAX_CUT_BPS}`;
  if (network === LOCAL_NETWORK) return null;
  const known = KNOWN_SPLIT_FACTORIES[network];
  if (!known) return `unknown network ${network}`;
  if (factory.toLowerCase() !== known) return `split factory ${factory} is not 0xSplits' PushSplitFactoryV2.2 on ${network}`;
  return null;
}

/**
 * Why a network's payment token can't be trusted, or null if it can. A client's spending limits
 * are in dollars, so they only mean something when the token is USDC.
 */
export function assetProblem(network: string, asset: string): string | null {
  if (network === LOCAL_NETWORK) return null;
  const known = USDC[network];
  if (!known) return `unknown network ${network}`;
  return asset.toLowerCase() === known.toLowerCase() ? null : `token ${asset} is not USDC on ${network}`;
}

export const SPLIT_OWNER = zeroAddress;
export const SPLIT_SALT = zeroHash;
/** Allocation units of the recipient; the operator gets cutBps units on top. */
const RECIPIENT_UNITS = 10_000n;

const splitTuple = {
  type: "tuple",
  components: [
    { name: "recipients", type: "address[]" },
    { name: "allocations", type: "uint256[]" },
    { name: "totalAllocation", type: "uint256" },
    { name: "distributionIncentive", type: "uint16" },
  ],
} as const;

export function splitParams(recipient: string, operator: string, cutBps: number): SplitParams {
  const cut = BigInt(cutBps);
  return {
    recipients: [getAddress(recipient), getAddress(operator)],
    allocations: [RECIPIENT_UNITS, cut],
    totalAllocation: RECIPIENT_UNITS + cut,
    distributionIncentive: 0,
  };
}

/** The factory's split wallet implementation: created first in its constructor, so at nonce 1. */
export function splitImplementation(factory: string): `0x${string}` {
  return getContractAddress({ from: getAddress(factory), nonce: 1n });
}

/** Init code of 0xSplits' modified minimal proxy (Clone.sol), as hashed by its initCodeHash. */
function cloneInitCode(implementation: string): Hex {
  return concat([
    "0x60593d8160093d39f336602c57343d527f",
    "0x9e4ac34f21c619cefc926c8bd93b54bf5a39c7ab2127a895af1cc0691d7e3dff",
    "0x593da1005b3d3d3d3d363d3d37363d73",
    getAddress(implementation),
    "0x5af43d3d93803e605757fd5bf3",
    // Clone.sol hashes 0x71 bytes from 0x0f: the 98-byte proxy plus 15 zero bytes after it.
    `0x${"00".repeat(15)}`,
  ]);
}

export function predictSplit(factory: string, recipient: string, operator: string, cutBps: number): `0x${string}` {
  const params = splitParams(recipient, operator, cutBps);
  const salt = keccak256(concat([encodeAbiParameters([splitTuple, { type: "address" }], [params, SPLIT_OWNER]), SPLIT_SALT]));
  return getContractAddress({
    opcode: "CREATE2",
    from: getAddress(factory),
    salt,
    bytecode: cloneInitCode(splitImplementation(factory)),
  });
}
