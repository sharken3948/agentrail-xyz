import type { Address, Hash } from "viem";

type Asset = { symbol: string; address: Address };
type TradeSide = "buy" | "sell";
type Classification = TradeSide | "transfer" | "unclassified";

export type PerformanceObservation = {
  hash: Hash;
  block: bigint;
  blockHash: Hash | null;
  logIndex: number;
  asset: Asset;
  stockRaw: bigint;
  confirmed: boolean;
  classification: Classification;
  reason: string;
  settlement: { raw: bigint; logIndex: number; swapLogIndex: number } | null;
  venue?: { pool: Address; factory: Address };
  timestamp: bigint | null;
  executionFee: bigint | null;
  l1Fee: bigint | null;
};

export type PerformanceWindow = {
  from: bigint;
  to: bigint;
  matchingLogs: number;
  analyzedLogs: number;
  discardedLogs: number;
};

export type AuditSelection = { asset: Asset; from: bigint; to: bigint };

export type PerformanceScope = { source: "audit"; selection?: AuditSelection } | {
  source: "live";
  from: bigint;
  to: bigint;
  finalizedHead?: bigint;
  windows: PerformanceWindow[];
  stop: "page-limit" | "deadline" | "upstream" | "limited" | "dense" | "window-changed" | null;
};

type VerifiedFill = PerformanceObservation & {
  classification: TradeSide;
  settlement: NonNullable<PerformanceObservation["settlement"]>;
};

function sameLog(a: PerformanceObservation, b: PerformanceObservation) {
  return a.block === b.block && a.blockHash?.toLowerCase() === b.blockHash?.toLowerCase() &&
    a.asset.address === b.asset.address && a.stockRaw === b.stockRaw && a.confirmed === b.confirmed &&
    a.classification === b.classification && a.timestamp === b.timestamp &&
    a.settlement?.raw === b.settlement?.raw && a.settlement?.logIndex === b.settlement?.logIndex &&
    a.settlement?.swapLogIndex === b.settlement?.swapLogIndex &&
    a.venue?.pool === b.venue?.pool && a.venue?.factory === b.venue?.factory &&
    a.executionFee === b.executionFee && a.l1Fee === b.l1Fee;
}

function utcDay(timestamp: bigint | null) {
  if (timestamp === null || timestamp < BigInt(0) || timestamp > BigInt("253402300799")) return null;
  return new Date(Number(timestamp) * 1000).toISOString().slice(0, 10);
}

function feeTotal(trades: VerifiedFill[], key: "executionFee" | "l1Fee") {
  let count = 0;
  let wei = BigInt(0);
  for (const trade of trades) {
    const amount = trade[key];
    if (amount === null || amount < BigInt(0)) continue;
    count++;
    wei += amount;
  }
  return { count, wei: count ? wei : null };
}

export function analyzeWalletPerformance(wallet: Address, observations: readonly PerformanceObservation[], scope: PerformanceScope) {
  const groups = new Map<string, { logs: Map<number, PerformanceObservation>; conflict: boolean }>();
  for (const row of observations) {
    const hash = row.hash.toLowerCase();
    const group = groups.get(hash) ?? { logs: new Map<number, PerformanceObservation>(), conflict: false };
    const existing = group.logs.get(row.logIndex);
    if (!existing) group.logs.set(row.logIndex, row);
    else if (!sameLog(existing, row)) group.conflict = true;
    groups.set(hash, group);
  }

  const trades: VerifiedFill[] = [];
  let receiptConfirmed = 0;
  let transferOnly = 0;
  let conflicts = 0;
  const unresolved: { hash: Hash; block: bigint; reasons: string[] }[] = [];

  for (const { logs, conflict } of groups.values()) {
    const rows = [...logs.values()];
    const first = rows[0];
    const inconsistentBlock = rows.some(row => row.block !== first.block ||
      row.blockHash?.toLowerCase() !== first.blockHash?.toLowerCase());
    const consistent = !conflict && !inconsistentBlock;
    const confirmed = consistent && rows.every(row => row.confirmed);
    if (!consistent) conflicts++;
    if (confirmed) receiptConfirmed++;

    const { classification, settlement, stockRaw } = first;
    if (confirmed && rows.length === 1 && (classification === "buy" || classification === "sell") &&
        stockRaw > BigInt(0) && settlement && settlement.raw > BigInt(0)) {
      trades.push({ ...first, classification, settlement });
    } else if (confirmed && rows.length === 1 && classification === "transfer") {
      transferOnly++;
    } else {
      const reasons = rows.filter(row => row.classification === "unclassified").map(row => row.reason);
      const reason = !consistent ? "Conflicting observations for this transaction." :
        !confirmed ? "A successful receipt match is missing." :
        reasons.length ? null : "A single fully evidenced B20/USDC settlement could not be established.";
      if (reason) reasons.unshift(reason);
      unresolved.push({ hash: first.hash, block: first.block, reasons: [...new Set(reasons)] });
    }
  }

  trades.sort((a, b) => a.block === b.block ? b.logIndex - a.logIndex : a.block > b.block ? -1 : 1);
  const assets = new Map<Address, Asset & { buys: number; sells: number; buyUsdc: bigint; sellUsdc: bigint; grossUsdc: bigint }>();
  const activeBlocks = new Set<bigint>();
  const activeDays = new Map<string, number>();
  let buys = 0;
  let sells = 0;
  let grossUsdc = BigInt(0);

  for (const trade of trades) {
    const { asset, settlement: { raw }, classification } = trade;
    const totals = assets.get(asset.address) ?? { ...asset, buys: 0, sells: 0,
      buyUsdc: BigInt(0), sellUsdc: BigInt(0), grossUsdc: BigInt(0) };
    if (classification === "buy") {
      buys++;
      totals.buys++;
      totals.buyUsdc += raw;
    } else {
      sells++;
      totals.sells++;
      totals.sellUsdc += raw;
    }
    totals.grossUsdc += raw;
    grossUsdc += raw;
    assets.set(asset.address, totals);
    activeBlocks.add(trade.block);
    const day = utcDay(trade.timestamp);
    if (day) activeDays.set(day, (activeDays.get(day) ?? 0) + 1);
  }

  const datedTrades = [...activeDays.values()].reduce((sum, count) => sum + count, 0);
  const requestedBlocks = scope.source === "live" ? scope.to - scope.from + BigInt(1) : null;
  const fullyTraversedBlocks = scope.source === "live"
    ? scope.windows.reduce((sum, window) => window.analyzedLogs < window.matchingLogs
      ? sum : sum + window.to - window.from + BigInt(1), BigInt(0))
    : null;
  const discardedLogs = scope.source === "live" ? scope.windows.reduce((sum, window) => sum + window.discardedLogs, 0) : null;
  const traversed = scope.source === "live" && scope.stop === null && fullyTraversedBlocks === requestedBlocks;
  const tradesPerThousandBlocks = traversed && !discardedLogs && !conflicts && requestedBlocks && requestedBlocks > BigInt(0)
    ? trades.length * 1000 / Number(requestedBlocks) : null;

  return {
    wallet, scope, observations, trades, unresolved,
    verified: { buys, sells, grossUsdc, executionFees: feeTotal(trades, "executionFee"), l1Fees: feeTotal(trades, "l1Fee") },
    derived: {
      assets: [...assets.values()].sort((a, b) => a.grossUsdc === b.grossUsdc
        ? a.symbol.localeCompare(b.symbol) : a.grossUsdc > b.grossUsdc ? -1 : 1)
        .map(asset => ({ ...asset, volumeShareBasisPoints: Number(asset.grossUsdc * BigInt(10_000) / grossUsdc) })),
      activeBlocks: activeBlocks.size,
      activeDays: [...activeDays].sort(([a], [b]) => b.localeCompare(a)).map(([day, count]) => ({ day, count })),
      firstTradeBlock: trades.at(-1)?.block ?? null,
      lastTradeBlock: trades[0]?.block ?? null,
      tradesPerActiveBlock: activeBlocks.size ? trades.length / activeBlocks.size : null,
      tradesPerThousandBlocks,
      unclassifiedRatio: groups.size ? unresolved.length / groups.size : null,
    },
    coverage: {
      observedTransactions: groups.size, receiptConfirmed, transferOnly, unclassified: unresolved.length, conflicts,
      datedTrades, requestedBlocks, fullyTraversedBlocks, traversed, discardedLogs,
    },
    unavailable: { realizedPnl: "Insufficient verified history" },
  } as const;
}

export type WalletPerformance = ReturnType<typeof analyzeWalletPerformance>;
