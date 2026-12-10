import "server-only";

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../identity/profile";
import { localDataDir } from "../storage/runtime";
import { addRational } from "../wallet-refresh/model";
import { parseBaseAddress } from "../wallets/model";

export type Trade = {
  tx: string; block: number; status: "BUY" | "SELL"; token: string; symbol: string;
  usdc_raw: string; realized_usdc_raw_exact: string | null; sale_unknown_basis_raw: string | null; bound_agent_ids: string[];
};
export type Position = {
  token: string; symbol: string; opening_raw: string | null; current_raw: string | null; display_raw: string | null;
  decimals: number | null; unknown_basis_raw: string | null;
  inventory_status: "analysis_in_progress" | "current_unavailable" | "opening_unavailable" | "movements_unverified" |
    "reconciled_indexed" | "balance_mismatch";
};
type Movement = { tx: string; block: number; status: "BUY" | "SELL" | "direct_transfer" | "unresolved";
  canonical_receipt: boolean };
export type WalletAnalysis = {
  wallet: string; stage_status: "finished" | "in_progress"; analyzed_at: string;
  from_block: number; through_block: number; start_timestamp: number; target_timestamp: number; target_hash: string;
  coverage: { discovery: "indexed_terminal" | "unavailable"; indexed_transfers: number | null;
    indexed_pages?: { fromAddress: number; toAddress: number }; evidence_failures?: number;
    candidates: number | null; candidates_processed: number; canonical_receipts: number; unresolved: number;
    direct_transfers: number; opening_available: number; current_available: number; catalog_size: number;
    inventory_reconciled: number; realized: "verified_fifo_subset" | "unavailable";
    unrealized: "trusted_prices_unavailable"; full_chain_completeness: false;
    registry: "known_ids_reconciled" | "no_candidate_positions" | "unavailable" };
  buys: number; sells: number; sales_with_basis: number; volume_usdc_raw: string;
  realized_usdc_raw_exact: string | null; trades: Trade[]; positions: Position[];
  movements?: Movement[];
};

const hash = (v: unknown) => typeof v === "string" && /^0x[0-9a-f]{64}$/.test(v);
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const raw = (v: unknown): v is string => typeof v === "string" && /^\d{1,78}$/.test(v);
const ratio = (v: unknown) => v === null || typeof v === "string" && /^-?\d{1,180}(?:\/[1-9]\d{0,180})?$/.test(v);
const maybeRaw = (v: unknown) => v === null || raw(v);
const statuses = ["analysis_in_progress", "current_unavailable", "opening_unavailable", "movements_unverified",
  "reconciled_indexed", "balance_mismatch"];

export function parseWalletAnalysis(value: unknown, wallet: string): WalletAnalysis | null {
  if (!isRecord(value) || value.version !== 1 || value.wallet !== wallet || value.checkpoint_advanced !== false ||
      (value.stage_status !== "finished" && value.stage_status !== "in_progress") ||
      typeof value.analyzed_at !== "string" || !Number.isFinite(Date.parse(value.analyzed_at)) ||
      !count(value.from_block) || !count(value.through_block) || value.from_block > value.through_block ||
      !count(value.start_timestamp) || !count(value.target_timestamp) || value.target_timestamp - value.start_timestamp !== 604_800 ||
      !hash(value.target_hash) || !isRecord(value.coverage) ||
      !count(value.buys) || !count(value.sells) || !count(value.sales_with_basis) || !raw(value.volume_usdc_raw) ||
      !ratio(value.realized_usdc_raw_exact) || !Array.isArray(value.trades) || value.trades.length > 1_000 ||
      !Array.isArray(value.positions) || value.positions.length > 435) return null;
  const c = value.coverage;
  if (c.full_chain_completeness !== false || c.catalog_size !== 435 ||
      ![c.candidates_processed, c.canonical_receipts, c.unresolved, c.direct_transfers, c.opening_available,
        c.current_available, c.inventory_reconciled].every(count) ||
      ![c.candidates, c.indexed_transfers].every(v => v === null || count(v)) ||
      !["indexed_terminal", "unavailable"].includes(String(c.discovery)) ||
      !["known_ids_reconciled", "no_candidate_positions", "unavailable"].includes(String(c.registry)) ||
      !["verified_fifo_subset", "unavailable"].includes(String(c.realized)) || c.unrealized !== "trusted_prices_unavailable") return null;
  if (c.evidence_failures !== undefined && !count(c.evidence_failures)) return null;
  const trades = value.trades as Trade[];
  const from = value.from_block, through = value.through_block;
  if (value.movements !== undefined) {
    if (!Array.isArray(value.movements) || value.movements.length !== c.candidates_processed ||
        value.movements.some(row => !isRecord(row) || !hash(row.tx) || !count(row.block) || row.block < from ||
          row.block > through || !["BUY", "SELL", "direct_transfer", "unresolved"].includes(String(row.status)) ||
          typeof row.canonical_receipt !== "boolean" || !row.canonical_receipt && row.status !== "unresolved")) return null;
    const movements = value.movements as Movement[];
    const byHash = new Map(movements.map(row => [row.tx, row]));
    if (byHash.size !== movements.length ||
        movements.filter(row => row.canonical_receipt).length !== c.canonical_receipts ||
        movements.filter(row => row.status === "unresolved").length !== c.unresolved ||
        movements.filter(row => row.status === "direct_transfer").length !== c.direct_transfers) return null;
    if (trades.some(trade => !isRecord(trade) || typeof trade.tx !== "string" ||
        byHash.get(trade.tx)?.status !== trade.status || byHash.get(trade.tx)?.block !== trade.block)) return null;
  }
  if (trades.some(trade => !isRecord(trade) || !hash(trade.tx) || !count(trade.block) ||
      trade.block < from || trade.block > through || !parseBaseAddress(trade.token) ||
      (trade.status !== "BUY" && trade.status !== "SELL") || typeof trade.symbol !== "string" || !raw(trade.usdc_raw) ||
      !ratio(trade.realized_usdc_raw_exact) || !maybeRaw(trade.sale_unknown_basis_raw) ||
      trade.status === "BUY" && (trade.realized_usdc_raw_exact !== null || trade.sale_unknown_basis_raw !== null) ||
      trade.realized_usdc_raw_exact !== null && trade.sale_unknown_basis_raw !== "0" ||
      !Array.isArray(trade.bound_agent_ids) || !trade.bound_agent_ids.length ||
        trade.bound_agent_ids.some(id => typeof id !== "string" || !/^\d{1,78}$/.test(id)))) return null;
  const priced = trades.filter(trade => trade.realized_usdc_raw_exact !== null).length;
  if (trades.length !== value.buys + value.sells || trades.filter(trade => trade.status === "BUY").length !== value.buys ||
      new Set(trades.map(trade => trade.tx)).size !== trades.length || priced !== value.sales_with_basis ||
      (priced > 0) !== (value.realized_usdc_raw_exact !== null) || (priced > 0) !== (c.realized === "verified_fifo_subset") ||
      trades.reduce<string | null>((total, trade) => addRational(total, trade.realized_usdc_raw_exact), null) !== value.realized_usdc_raw_exact ||
      Number(c.canonical_receipts) > Number(c.candidates_processed) || Number(c.candidates_processed) > Number(c.candidates ?? 0) ||
      trades.length + Number(c.unresolved) + Number(c.direct_transfers) !== Number(c.candidates_processed) ||
      Number(c.inventory_reconciled) > Math.min(Number(c.current_available), Number(c.opening_available)) ||
      trades.reduce((amount, trade) => amount + BigInt(trade.usdc_raw), BigInt(0)) !== BigInt(value.volume_usdc_raw)) return null;
  if (value.positions.some(position => !isRecord(position) || !parseBaseAddress(position.token) ||
      typeof position.symbol !== "string" || !maybeRaw(position.opening_raw) || !maybeRaw(position.current_raw) ||
      !maybeRaw(position.display_raw) || !maybeRaw(position.unknown_basis_raw) ||
      !(position.decimals === null || count(position.decimals) && position.decimals <= 255) ||
      !statuses.includes(String(position.inventory_status)))) return null;
  return value as unknown as WalletAnalysis;
}

export function fulfillsWalletReport(report: WalletAnalysis) {
  const c = report.coverage;
  const pages = c.indexed_pages;
  return report.stage_status === "finished" && Boolean(report.movements) && c.discovery === "indexed_terminal" && !!pages &&
    [pages.fromAddress, pages.toAddress].every(count => Number.isSafeInteger(count) && count > 0 && count <= 24) &&
    c.evidence_failures === 0 && c.candidates !== null && c.indexed_transfers !== null &&
    c.indexed_transfers >= c.candidates && c.canonical_receipts === c.candidates && c.candidates_processed === c.candidates &&
    c.registry === (c.candidates ? "known_ids_reconciled" : "no_candidate_positions");
}

export async function readWalletAnalysis(wallet: string, directory = join(localDataDir, "data", "wallet-refresh-phase4d", "reports")) {
  const address = parseBaseAddress(wallet)?.toLowerCase();
  if (!address) return null;
  try {
    return parseWalletAnalysis(JSON.parse(await readFile(join(directory, address, "latest.json"), "utf8")), address);
  } catch { return null; }
}
