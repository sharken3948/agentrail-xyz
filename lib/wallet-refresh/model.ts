import type { Address } from "viem";
import type { WalletAnalysis } from "../wallet-analysis/report";

export type Header = { block: number; hash: string };
export type ReportTerms = { amount: string; recipient: Address };
export type ReportPeriod = { opening: Header; target: Header; cutoff: number; targetTime: number;
  source: "base" | "historical-fixture" };
export type PublishedReport = { report: WalletAnalysis; source: ReportPeriod["source"];
  status: "in_progress" | "fulfilled" | "incomplete" };
type Position = {
  balance_raw: string; display_raw?: string; decimals: number; multiplier_wad: string;
  lots: { raw: string; basis: string | null }[];
};
export type Checkpoint = {
  wallet: string; header: Header; bindings: Record<string, string>; inventory: Record<string, Position>;
  versions: { catalog_sha256: string; classifier_sha256: string };
};
export type Totals = {
  buys: number; sells: number; pricedSales: number; volumeRaw: string; realizedRaw: string | null;
};
export type VerifiedRefreshTrade = {
  hash: string; block: number; token: string; side: "BUY" | "SELL"; settledUsdcRaw: string; realizedRaw: string | null;
};
export type PublicRefresh = {
  through: number; from: number | null; refreshedAt: number | null; totals: Totals;
  recentTrades?: VerifiedRefreshTrade[];
  positions: { token: string; balanceRaw: string; displayRaw: string; decimals: number;
    knownBasisQuantityRaw: string; unknownBasisQuantityRaw: string; knownBasisRaw: string | null }[];
};
export type JobPhase = "pinning" | "quoted" | "paying" | "queued" | "running" | "complete" | "failed" | "expired";
export type PublicJob = {
  id: string; wallet: string; phase: JobPhase; opening: Header; target: Header | null;
  verifiedThrough: number; failure: string | null; payer: string | null;
  expiresAt: number;
  maxBlocks?: number;
  reportTerms?: ReportTerms;
  period?: ReportPeriod;
  candidatesProcessed?: number;
  refund?: "due" | "awaiting-finality" | "refunded";
};
export type WorkerResult =
  | { kind: "complete"; checkpoint: Checkpoint; totals: Totals; trades?: VerifiedRefreshTrade[] }
  | { kind: "progress"; through: number }
  | { kind: "report-pin"; period: ReportPeriod }
  | { kind: "report-stage"; report: unknown }
  | { kind: "retry" | "failed"; through: number; reason: "unavailable" | "incomplete" | "canonical" | "budget" };
export const emptyTotals: Totals = { buys: 0, sells: 0, pricedSales: 0, volumeRaw: "0", realizedRaw: null };

export function sameHeader(a: Header, b: Header) {
  return a.block === b.block && a.hash === b.hash;
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== BigInt(0)) [a, b] = [b, a % b];
  return a < BigInt(0) ? -a : a;
}

export function addRational(a: string | null, b: string | null) {
  if (a === null || b === null) return a ?? b;
  const [an, ad = BigInt(1)] = a.split("/").map(BigInt);
  const [bn, bd = BigInt(1)] = b.split("/").map(BigInt);
  const numerator = an * bd + bn * ad, denominator = ad * bd;
  const divisor = gcd(numerator, denominator);
  return denominator === divisor ? String(numerator / divisor) : `${numerator / divisor}/${denominator / divisor}`;
}

export function addTotals(a: Totals, b: Totals): Totals {
  return { buys: a.buys + b.buys, sells: a.sells + b.sells, pricedSales: a.pricedSales + b.pricedSales,
    volumeRaw: String(BigInt(a.volumeRaw) + BigInt(b.volumeRaw)), realizedRaw: addRational(a.realizedRaw, b.realizedRaw) };
}

export function publicRefresh(checkpoint: Checkpoint, totals: Totals, from: number | null, refreshedAt: number | null): PublicRefresh {
  const positions = Object.entries(checkpoint.inventory).map(([token, position]) => {
    let known = BigInt(0), unknown = BigInt(0), basis: string | null = null;
    for (const lot of position.lots) {
      if (lot.basis === null) unknown += BigInt(lot.raw);
      else {
        known += BigInt(lot.raw);
        basis = addRational(basis, lot.basis);
      }
    }
    return { token, balanceRaw: position.balance_raw, decimals: position.decimals,
      displayRaw: position.display_raw ?? String(BigInt(position.balance_raw) * BigInt(position.multiplier_wad) / BigInt(10) ** BigInt(18)),
      knownBasisQuantityRaw: String(known), unknownBasisQuantityRaw: String(unknown), knownBasisRaw: basis };
  });
  return { through: checkpoint.header.block, from, refreshedAt, totals, positions };
}

export function validRefreshTrades(trades: VerifiedRefreshTrade[], totals: Totals, opening: number, through: number) {
  if (!Array.isArray(trades) || trades.length > 1_000) return false;
  const hashes = new Set<string>();
  let buys = 0, sells = 0, priced = 0, volume = BigInt(0), realized: string | null = null;
  for (const row of trades) {
    if (!row || !/^0x[0-9a-f]{64}$/.test(row.hash) || hashes.has(row.hash) || !/^0x[0-9a-f]{40}$/.test(row.token) ||
        !Number.isSafeInteger(row.block) || row.block <= opening || row.block > through ||
        !/^[1-9]\d{0,77}$/.test(row.settledUsdcRaw) || (row.side !== "BUY" && row.side !== "SELL") ||
        (row.realizedRaw !== null && (row.side !== "SELL" || !/^-?\d+(?:\/[1-9]\d*)?$/.test(row.realizedRaw)))) return false;
    hashes.add(row.hash);
    if (row.side === "BUY") buys++;
    else sells++;
    volume += BigInt(row.settledUsdcRaw);
    if (row.realizedRaw !== null) {
      priced++;
      realized = addRational(realized, row.realizedRaw);
    }
  }
  return buys === totals.buys && sells === totals.sells && priced === totals.pricedSales &&
    String(volume) === totals.volumeRaw && realized === totals.realizedRaw;
}
