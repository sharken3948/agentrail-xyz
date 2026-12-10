import assert from "node:assert/strict";
import { test } from "node:test";
import type { Address, Hash, Log } from "viem";
import routedAudit from "../data/routed-wallet-audit.json";
import type { B20Client } from "../lib/b20/evidence";
import { analyzeWalletPerformance } from "../lib/performance/analytics";
import { auditedObservations, auditedWallets, lookupAuditedPerformance } from "../lib/performance/audit";
import { collectWalletPerformance, performanceBounds } from "../lib/performance/server";
import { findCapturedLogs, phase7Trades, replayClient } from "./fixtures/phase7-replay";

const mixed = "0x03a76CD88814C9fcF57d12D7C1c0E2969E613e31";
const split = "0xB88bb63113b50Ff258138d8349e8521e2bF43654";

test("all audited wallets reconcile to nine verified fills and retain unresolved transaction coverage", () => {
  const reports = auditedWallets.map(wallet => lookupAuditedPerformance(wallet)!);
  assert.equal(reports.length, 13);
  const sum = (metric: (report: typeof reports[number]) => number) =>
    reports.reduce((total, report) => total + metric(report), 0);
  assert.equal(sum(report => report.verified.buys), 4);
  assert.equal(sum(report => report.verified.sells), 5);
  assert.equal(sum(report => report.coverage.observedTransactions), 24);
  assert.equal(sum(report => report.coverage.receiptConfirmed), 24);
  assert.equal(sum(report => report.coverage.transferOnly), 1);
  assert.equal(sum(report => report.coverage.unclassified), 14);

  for (const report of reports) {
    assert.equal(report.scope.source, "audit");
    assert.equal(report.derived.tradesPerThousandBlocks, null);
    assert.equal(report.verified.executionFees.wei, null);
    assert.equal(report.verified.l1Fees.wei, null);
    assert.equal(report.coverage.datedTrades, 0);
    assert.equal(report.unavailable.realizedPnl, "Insufficient verified history");
    for (const trade of report.trades) {
      const expected = routedAudit.replay.find(row => row.wallet === report.wallet && row.hash === trade.hash)!;
      const detail = routedAudit.transactions.find(row => row.wallet === report.wallet && row.hash === trade.hash)!;
      const quote = detail.walletFlows.find(flow => flow.symbol === "USDC")!;
      assert.equal(trade.stockRaw, BigInt(expected.transfer[0].amount));
      assert.equal(trade.logIndex, expected.transfer[0].index);
      assert.deepEqual(trade.settlement, { raw: BigInt(quote.raw), logIndex: quote.index, swapLogIndex: detail.swaps[0].index });
    }
  }
});

test("derives exact USDC volume and per-asset exposure from opposing audited fills", () => {
  const report = lookupAuditedPerformance(mixed)!;
  assert.deepEqual([report.verified.buys, report.verified.sells, report.verified.grossUsdc], [1, 1, BigInt(326746947)]);
  assert.deepEqual(report.derived.assets.map(({ symbol, buyUsdc, sellUsdc, volumeShareBasisPoints }) =>
    [symbol, buyUsdc, sellUsdc, volumeShareBasisPoints]), [
    ["MSTRc", BigInt(264975767), BigInt(0), 8109],
    ["SNDKc", BigInt(0), BigInt(61771180), 1890],
  ]);
  assert.equal(report.derived.unclassifiedRatio, 0);
  assert.equal(report.derived.activeBlocks, 2);
  assert.equal(report.derived.tradesPerActiveBlock, 1);
  assert.equal(report.derived.firstTradeBlock, BigInt(59089802));
  assert.equal(report.derived.lastTradeBlock, BigInt(59114018));
  assert.equal(lookupAuditedPerformance(mixed.toLowerCase() as Address)?.verified.grossUsdc, BigInt(326746947));
  assert.equal(lookupAuditedPerformance("0x0000000000000000000000000000000000000044"), null);
});

test("counts split-route observations once per transaction without crediting visible USDC movements", () => {
  const observations = auditedObservations(split);
  assert.equal(observations.length, 4);
  const report = analyzeWalletPerformance(split, [...observations, ...observations], { source: "audit" });
  assert.equal(report.coverage.observedTransactions, 2);
  assert.equal(report.coverage.receiptConfirmed, 2);
  assert.equal(report.coverage.unclassified, 2);
  assert.equal(report.derived.unclassifiedRatio, 1);
  assert.equal(report.verified.grossUsdc, BigInt(0));
  assert.deepEqual(report.derived.assets, []);
  assert(report.unresolved.every(row => row.reasons.length === 1));
});

test("rejects missing or conflicting proof and counts duplicate verified fees once", () => {
  const [first, second] = auditedObservations(mixed);
  const paid = { ...first, executionFee: BigInt("9007199254740993"), l1Fee: BigInt(0), timestamp: BigInt(1780000000) };
  const report = analyzeWalletPerformance(mixed, [paid, paid, { ...second, settlement: null }], { source: "audit" });
  assert.equal(report.trades.length, 1);
  assert.equal(report.coverage.unclassified, 1);
  assert.deepEqual(report.verified.executionFees, { count: 1, wei: paid.executionFee });
  assert.deepEqual(report.verified.l1Fees, { count: 1, wei: BigInt(0) });
  assert.deepEqual(report.derived.activeDays, [{ day: "2026-05-28", count: 1 }]);
  const inconsistent = analyzeWalletPerformance(mixed, [paid, { ...paid, stockRaw: paid.stockRaw + BigInt(1) },
    { ...second, confirmed: false, executionFee: BigInt(50) }], { source: "audit" });
  assert.equal(inconsistent.trades.length, 0);
  assert.equal(inconsistent.coverage.conflicts, 1);
  assert.equal(inconsistent.coverage.unclassified, 2);
  assert.equal(inconsistent.verified.executionFees.wei, null);
});

test("keeps unavailable metrics distinct from observed zeros and withholds frequency on coverage gaps", () => {
  const from = BigInt(90);
  const to = BigInt(100);
  const window = { from, to, matchingLogs: 0, analyzedLogs: 0, discardedLogs: 0 };
  const empty = analyzeWalletPerformance(mixed, [], { source: "live", from, to, windows: [window], stop: null });
  assert.equal(empty.derived.unclassifiedRatio, null);
  assert.equal(empty.derived.tradesPerThousandBlocks, 0);
  assert.equal(empty.coverage.traversed, true);
  assert.equal(empty.unavailable.realizedPnl, "Insufficient verified history");
  const discarded = analyzeWalletPerformance(mixed, [], { source: "live", from, to,
    windows: [{ ...window, discardedLogs: 1 }], stop: null });
  assert.equal(discarded.derived.tradesPerThousandBlocks, null);
  assert.equal(discarded.coverage.discardedLogs, 1);
});

test("validates finalized-range bounds and uses the existing reconciliation engine across two windows", async () => {
  assert.deepEqual(performanceBounds("", ""), {});
  for (const input of [["1", undefined], ["01", "10"], ["7", "6"], ["1", "2001"], [["1"], "2"], ["1", "3e2"]]) {
    assert.equal(performanceBounds(...input as [unknown, unknown]), null);
  }
  const { client } = replayClient();
  const { wallet, hash, block } = phase7Trades[0];
  const bounds = { from: String(block - 500), to: String(block) };
  const signal = new AbortController().signal;
  const result = await collectWalletPerformance(client, wallet, bounds, signal);
  assert.equal(result.status, "ready");
  assert.equal(result.report.scope.source, "live");
  assert.equal(result.report.scope.windows.length, 2);
  assert.equal(result.report.scope.stop, null);
  assert.equal(result.report.coverage.fullyTraversedBlocks, BigInt(501));
  assert.equal(result.report.trades[0].hash, hash);
  assert.equal(result.report.verified.grossUsdc, BigInt(61771180));
  assert.equal(result.report.derived.tradesPerThousandBlocks, 1000 / 501);
  assert.equal((await collectWalletPerformance(client, wallet, { ...bounds, to: String(block + 1) }, signal)).status, "invalid-range");
});

test("preserves the successful window and reports incomplete coverage after provider failure", async () => {
  const { client } = replayClient();
  const { wallet, block } = phase7Trades[0];
  let headReads = 0;
  const intermittent: B20Client = {
    ...client,
    async getBlock(params) {
      if ("blockTag" in params && ++headReads === 2) throw new Error("test-only RPC error");
      return client.getBlock(params);
    },
  };
  const bounds = { from: String(block - 500), to: String(block) };
  const result = await collectWalletPerformance(intermittent, wallet, bounds, new AbortController().signal);
  assert.equal(result.status, "ready");
  assert.equal(result.report.scope.source, "live");
  assert.equal(result.report.scope.stop, "upstream");
  assert.equal(result.report.coverage.traversed, false);
  assert.equal(result.report.coverage.fullyTraversedBlocks, BigInt(500));
  assert.equal(result.report.derived.tradesPerThousandBlocks, null);
  assert.equal(result.report.trades.length, 1);
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await collectWalletPerformance(client, wallet, bounds, controller.signal), { status: "unavailable", reason: "deadline" });
});

test("caps enrichment at four pages and counts the open window as incomplete", async () => {
  const { client } = replayClient();
  const { wallet, block } = phase7Trades[0];
  const fixed = { fromBlock: BigInt(block), toBlock: BigInt(block) };
  const originalGetLogs = findCapturedLogs as (query: Parameters<typeof findCapturedLogs>[0]) => Log[];
  let logReads = 0;
  const busy = {
    ...client,
    async getLogs(query: Parameters<typeof findCapturedLogs>[0]) {
      logReads++;
      const captured = originalGetLogs(query);
      return captured.flatMap(log => [log, ...Array.from({ length: 48 }, (_, index) => ({
        ...log, logIndex: index, transactionHash: `0x${(index + 1).toString(16).padStart(64, "0")}` as Hash,
      }))]);
    },
  } as B20Client;
  const result = await collectWalletPerformance(busy, wallet, { from: String(fixed.fromBlock), to: String(fixed.toBlock) },
    new AbortController().signal);
  assert.equal(result.status, "ready");
  assert.equal(result.report.scope.source, "live");
  assert.equal(result.report.scope.stop, "page-limit");
  assert.equal(logReads, 16);
  assert.deepEqual(result.report.scope.windows.map(({ matchingLogs, analyzedLogs }) => [matchingLogs, analyzedLogs]), [[49, 48]]);
  assert.equal(result.report.coverage.fullyTraversedBlocks, BigInt(0));
  assert.equal(result.report.trades.length, 1);
});
