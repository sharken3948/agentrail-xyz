import type { Address } from "viem";
import { b20Assets } from "./assets";

type MarketStatus = "PASS" | "BLOCKED" | "FAILED";

// Market verification is pinned to the documented audit block. An execution policy
// must still authorize a trade and enforce its limits against current chain state.
export const copyReleaseMarket = {
  chainId: 8453,
  venue: "Aerodrome Slipstream",
  auditBlock: 65_058_788,
  automaticExecution: false,
  authorization: "operator-controlled-mainnet-pilot",
} as const;

export const deployedCopyPolicy = {
  address: "0x3f1357B670CdAc065F212E7cED9838Dde9Eb2A14",
  runtimeHash: "0x1bc1068071fc751f63cbb7ee840aa6d0018dfcc2a8f5bc170038f008598a6b4b",
  executor: "0x788Ce36aF88931B6174F47a4978931B762b257C9",
  token: b20Assets.find(asset => asset.symbol === "NVDAc")!,
} as const;

// Prepaid execution fee. The owner pays it in the same signed batch that creates the grant,
// because the deployed policy only lets the executor run the swap itself.
export const copyExecutionFee = {
  recipient: "0x540a0027509B1C9aA0a2c5C65491cC97083E16de",
  perOrderRaw: BigInt(10_000),
  maxOrders: 10,
} as const;

const assessment: readonly [string, MarketStatus, string][] = [
  ["NVDAc", "PASS", "Both sides passed the direct-pool market audit."],
  ["SNDKc", "FAILED", "Large orders breached the price impact limit and 50 USDC exact-output SELL failed."],
  ["ANTc", "BLOCKED", "The verified Anthropic token has no direct USDC pool on the checked Aerodrome factories."],
  ["GOOGLc", "PASS", "Both sides passed the direct-pool market audit."],
  ["AMZNc", "PASS", "Both sides passed the direct-pool market audit."],
  ["MSTRc", "PASS", "Both sides passed the direct-pool market audit."],
  ["METAc", "PASS", "Both sides passed the direct-pool market audit."],
  ["SPCXc", "PASS", "Both sides passed the direct-pool market audit."],
  ["AAPLc", "PASS", "Both sides passed the direct-pool market audit."],
  ["MUc", "FAILED", "BUY price impact breached the limit, exact-output SELL failed, and a matching oracle was unverified."],
];

export const copyReleaseAssets = assessment.map(([symbol, marketStatus, reason]) => {
  const asset = b20Assets.find(item => item.symbol === symbol);
  if (!asset) throw new Error("Copy release token missing from the verified catalog: " + symbol);
  return { ...asset, marketStatus, reason, inDeployedPolicy: asset.address === deployedCopyPolicy.token.address };
});

export function copyReleaseAsset(address: Address) {
  return copyReleaseAssets.find(item => item.address.toLowerCase() === address.toLowerCase());
}
