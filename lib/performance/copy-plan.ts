import { maxUint256, type Address, type Hex } from "viem";
import type { FollowTradeEvidence } from "./copyability";

const micro = BigInt(1_000_000);
export const copySlippageBps = 100;

export function limitCopyAmount(amount: bigint, sell: boolean) {
  const bps = BigInt(10_000);
  const slippage = BigInt(copySlippageBps);
  return sell ? amount * (bps + slippage) / bps : (amount * (bps - slippage) + bps - BigInt(1)) / bps;
}

export function parseUsdcBudget(value: string) {
  const result = /^(\d{0,78})(?:\.(\d{0,6}))?$/.exec(value.trim());
  if (!result) return null;
  const raw = BigInt(result[1] || "0") * micro + BigInt((result[2] ?? "").padEnd(6, "0"));
  return raw > BigInt(0) && raw <= maxUint256 ? raw : null;
}

export function tradeKey(trade: Pick<FollowTradeEvidence, "wallet" | "hash">) {
  return `${trade.wallet.toLowerCase()}:${trade.hash.toLowerCase()}`;
}

export function allocateCopyBudget<T extends Pick<FollowTradeEvidence, "settledUsdcRaw">>(
  trades: T[], budget: bigint,
) {
  const total = trades.reduce((sum, trade) => sum + BigInt(trade.settledUsdcRaw), BigInt(0));
  return trades.map(trade => ({
    trade, allocatedRaw: total > BigInt(0) ? (budget * BigInt(trade.settledUsdcRaw) / total).toString() : "0",
  }));
}

export type CopyOrder = { wallet: string; token: string; side: "BUY" | "SELL"; tradeHash?: string; amountRaw: string };
export type CopyTransaction = { from: Address; to: Address; data: Hex; value: "0x0"; chainId: "0x2105";
  gas: Hex; maxFeePerGas: Hex; maxPriorityFeePerGas: Hex };
export type CopyQuote = {
  side: "BUY" | "SELL";
  usdcRaw: string;
  tokenRaw: string;
  tokenLimitRaw: string;
  tokenDecimals: number;
  impactBps: number;
  slippageBps: number;
  block: number;
  blockHash: Hex;
  blockTimestamp: number;
  inRangeLiquidityRaw: string;
  simulation: "not-requested" | "blocked" | "approval-simulated" | "swap-simulated";
  expiresAt: number;
  tickSpacing: number;
  pool: Address;
  router: Address;
  readiness: string;
  action?: { kind: "approve" | "swap"; transaction: CopyTransaction };
};
