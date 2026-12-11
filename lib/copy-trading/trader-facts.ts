// Web-only trader facts for Explore and the copy pages. The copy worker never imports this file.
// Every value comes from recorded trades (the Explore snapshot or the live monitor); nothing is estimated.
import type { Monitor } from "./monitor";

type RecordedTrade = { symbol: string; usdcRaw: string; block: number; hash: string; timestamp?: number };
export type TraderFacts = {
  trades: number;
  nvdaTrades: number;
  lastNvda: { block: number; hash: string; timestamp?: number } | null;
  typicalUsdcRaw: string | null;
  // Only when the record proves a cost basis for at least one sale (a matched buy and sell).
  realizedRaw: string | null;
};

const median = (values: bigint[]) => {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / BigInt(2);
};

export function factsFromTrades(trades: RecordedTrade[], realized?: { raw: number | bigint | string | null; pricedSales: number }): TraderFacts {
  const nvda = trades.filter(trade => trade.symbol === "NVDAc");
  const last = nvda.reduce<RecordedTrade | null>((latest, trade) => !latest || trade.block > latest.block ? trade : latest, null);
  const typical = median(trades.map(trade => BigInt(trade.usdcRaw)));
  return {
    trades: trades.length, nvdaTrades: nvda.length,
    lastNvda: last ? { block: last.block, hash: last.hash, ...(last.timestamp && { timestamp: last.timestamp }) } : null,
    typicalUsdcRaw: typical === null ? null : String(typical),
    realizedRaw: realized && realized.pricedSales > 0 && realized.raw !== null ? String(realized.raw) : null,
  };
}

// Snapshot record: trades carry USDC as a number of raw units.
export function snapshotFacts(performance: { trades: { symbol: string; usdc: number; block: number; hash: string }[]; realized: number | null; pricedSales: number }) {
  return factsFromTrades(performance.trades.map(trade => ({ symbol: trade.symbol, usdcRaw: String(trade.usdc), block: trade.block, hash: trade.hash })),
    { raw: performance.realized, pricedSales: performance.pricedSales });
}

// Live monitor record (the demo agent). No cost basis is proven there, so realized PnL stays n/a.
export function monitorFacts(monitor: Pick<Monitor, "trades">) {
  return factsFromTrades(monitor.trades.map(trade => ({ symbol: trade.symbol, usdcRaw: trade.usdcRaw, block: trade.block, hash: trade.hash, timestamp: trade.timestamp })));
}
