import assert from "node:assert/strict";
import test from "node:test";
import { parseWalletAnalysis } from "../lib/wallet-analysis/report";

const wallet = "0x" + "12".repeat(20);
const token = "0x" + "21".repeat(20);
const tx = "0x" + "ba".repeat(32);
const fixture = {
  version: 1, wallet, checkpoint_advanced: false, stage_status: "in_progress", analyzed_at: "2026-11-29T12:00:00Z",
  from_block: 100, through_block: 1000, start_timestamp: 1_800_000_000, target_timestamp: 1_800_604_800, target_hash: tx,
  coverage: { discovery: "indexed_terminal", indexed_transfers: 3, candidates: 3, candidates_processed: 1,
    canonical_receipts: 1, unresolved: 0, direct_transfers: 0, opening_available: 415, current_available: 435,
    catalog_size: 435, inventory_reconciled: 0, realized: "unavailable", unrealized: "trusted_prices_unavailable",
    registry: "known_ids_reconciled", full_chain_completeness: false },
  buys: 0, sells: 1, sales_with_basis: 0, volume_usdc_raw: "900000",
  realized_usdc_raw_exact: null,
  trades: [{ tx, block: 200, status: "SELL", token, symbol: "Sample", bound_agent_ids: ["100"],
    usdc_raw: "900000", realized_usdc_raw_exact: null, sale_unknown_basis_raw: "1000" }],
  positions: [{ token, symbol: "Sample", opening_raw: null, current_raw: "12", display_raw: "12", decimals: 8,
    unknown_basis_raw: null, inventory_status: "opening_unavailable" }],
};

test("verified sale and target holdings survive an unavailable opening and PnL", () => {
  assert.deepEqual(parseWalletAnalysis(fixture, wallet), fixture);
  assert.equal(parseWalletAnalysis(fixture, token), null);
});

test("wallet analysis rejects checkpoint promotion and fabricated PnL or reconciliation counts", () => {
  assert.equal(parseWalletAnalysis({ ...fixture, checkpoint_advanced: true }, wallet), null);
  assert.equal(parseWalletAnalysis({ ...fixture, realized_usdc_raw_exact: "500" }, wallet), null);
  assert.equal(parseWalletAnalysis({ ...fixture, coverage: { ...fixture.coverage, inventory_reconciled: 435 } }, wallet), null);
  assert.equal(parseWalletAnalysis({ ...fixture, coverage: { ...fixture.coverage, full_chain_completeness: true } }, wallet), null);
  assert.equal(parseWalletAnalysis({ ...fixture, trades: [{ ...fixture.trades[0], bound_agent_ids: [] }] }, wallet), null);
});
