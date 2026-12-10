import assert from "node:assert/strict";
import { test } from "node:test";
import type { Address, Hash } from "viem";
import {
  activityLabel, collectIdentities, discoveryStats, matchTransfers, pageDiscovery, planRanges, summarizeCoverage,
  type DiscoveryRow, type IdentityEvent, type TransferObservation,
} from "../lib/discovery/model";

const wallet: Address = "0x1234567890abcdef1234567890abcdef12345678";
const alternate: Address = "0x0000000000000000000000000000000000000005";
const hash: Hash = `0x${"11".repeat(32)}`;
const second: Hash = `0x${"22".repeat(32)}`;
const event: IdentityEvent = { id: "123", source: "registration", hash, block: 101 };
const transfer: TransferObservation = { from: wallet, to: wallet, asset: "NVDAc", hash, block: 102, index: 11 };

test("makes aligned inclusive ranges and enforces scan bounds", () => {
  assert.deepEqual(planRanges(100, 1100), [{ from: 100, to: 599 }, { from: 600, to: 1099 }, { from: 1100, to: 1100 }]);
  assert.throws(() => planRanges(0, 15000));
  assert.throws(() => planRanges(100, 99));
  assert.throws(() => planRanges(1, 10, 501));
});

test("deduplicates registry identities while retaining registration provenance", () => {
  const windows = [
    { from: 100, to: 105, registrations: [event], wallets: [{ ...event, source: "wallet" as const, id: "90" }] },
    { from: 106, to: 110, wallets: [{ ...event, source: "wallet" as const, hash: second, block: 107 }] },
  ];
  assert.deepEqual(collectIdentities(windows).find(entry => entry.id === event.id), event);
  assert.equal(collectIdentities(windows).length, 2);
});

test("matches wallet addresses case-insensitively and deduplicates self transfers and repeated logs", () => {
  const caseChanged = `0x${wallet.slice(2).toUpperCase()}` as Address;
  const later = { ...transfer, hash: second, from: alternate, to: wallet };
  const { matches, transferLogs } = matchTransfers([{ from: 100, to: 105, transfers: [transfer, transfer, later] }], [caseChanged, alternate]);
  assert.equal(transferLogs, 2);
  assert.deepEqual([...matches.get(wallet)?.values() ?? []], [transfer, later]);
  assert.deepEqual([...matches.get(alternate)?.values() ?? []], [later]);
});

test("marks failed windows separately from successful windows with zero results", () => {
  const coverage = summarizeCoverage([
    { from: 100, to: 104, registrations: [], wallets: [], transfers: [] },
    { from: 105, to: 109, registrations: [] },
  ]);
  assert.deepEqual(coverage, {
    registrationBlocks: 10, walletEventBlocks: 5, transferBlocks: 5,
    gaps: [{ from: 105, to: 109, missing: ["wallets", "transfers"] }],
  });
  assert.equal(activityLabel(0, 0), "Activity scan unavailable");
  assert.equal(activityLabel(0, 5), "None observed in scanned blocks");
});

test("counts shared registered wallets once and keeps unclassified activity separate", () => {
  const row: DiscoveryRow = { id: event.id, event, wallet, resolution: "registered", activity: [
    { asset: "NVDAc", hash, block: 102, status: "buy" },
    { asset: "NVDAc", hash: second, block: 103, status: "unclassified" },
  ] };
  const other = { ...row, id: "124" };
  const unset: DiscoveryRow = { ...row, wallet: null, activity: [], resolution: "unset" };
  assert.deepEqual(discoveryStats([row, other, unset]), { wallets: 1, active: 1, transactions: 2, verified: 1, unclassified: 1 });
});

test("paginates candidates without ranking and keeps the scoped activity filter", () => {
  const rows: DiscoveryRow[] = Array.from({ length: 21 }, (_, i) => ({
    id: String(i), event, wallet, resolution: "registered",
    activity: i === 20 ? [{ asset: "NVDAc", hash, block: 102, status: "transfer" }] : [],
  }));
  assert.deepEqual(pageDiscovery(rows, "2", false).rows.map(row => row.id), ["20"]);
  assert.deepEqual(pageDiscovery(rows, "900", true).rows.map(row => row.id), ["20"]);
  assert.equal(pageDiscovery(rows, ["2"], false).currentPage, 1);
});
