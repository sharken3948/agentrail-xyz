export type CopyPositionEvidence = {
  mode: "copy-position";
  wallet: string;
  token: string;
  observedThrough: number;
  balanceRaw: string;
  unknownBasisRaw: string | null;
  source: "verified-checkpoint" | "seven-day-analysis";
};

export type FollowTradeEvidence = {
  chainId: 8453;
  mode: "follow-trade";
  source: "historical-snapshot" | "seven-day-analysis" | "verified-forward-refresh";
  wallet: string;
  token: string;
  side: "BUY" | "SELL";
  hash: string;
  block: number;
  settledUsdcRaw: string;
};

export const probeUsdcRaw = "10000000";
export const quoteLifetimeSeconds = 60;
export const maxObservedPriceMoveBps = 500;

export type MarketRoute = {
  factory: string;
  pool: string;
  router: string;
  quoter: string;
  tickSpacing: number;
  inRangeLiquidityRaw: string;
  buyTokenOutRaw: string;
  sellTokenInRaw: string;
  sellUsdcOutRaw: string;
  buyPriceMoveBps: number;
  sellPriceMoveBps: number;
};

export type CopyabilityAssessment = {
  chainId: 8453;
  token: string;
  wallet: string | null;
  status: "unavailable" | "stale" | "no-supported-route" | "quote-unavailable" | "impact-too-high" | "quoted";
  settlementAsset: "USDC";
  buyUsdcInRaw: string;
  block: { number: number; hash: string; timestamp: number } | null;
  expiresAt: number | null;
  route: MarketRoute | null;
  currentBalanceRaw: string | null;
  transfer: "source-to-pool-simulated" | "no-balance" | "unverified";
  transferAmountRaw: string | null;
  execution: "requires-follower-simulation";
  slippageBps: null;
};

export function priceMoveBps(before: bigint, after: bigint) {
  if (before <= BigInt(0) || after <= BigInt(0)) return null;
  const start = before * before, end = after * after;
  const difference = start >= end ? start - end : end - start;
  const bps = (difference * BigInt(10_000) + start - BigInt(1)) / start;
  return Number(bps <= BigInt(Number.MAX_SAFE_INTEGER) ? bps : BigInt(Number.MAX_SAFE_INTEGER));
}
