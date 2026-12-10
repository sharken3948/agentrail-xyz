import assert from "node:assert/strict";
import { createBaseRpc } from "../lib/base/rpc";
import audit from "../data/routed-wallet-audit.json";
import { createReconciliationHandler, type ReconciliationResult } from "../lib/reconciliation/api";
import { phase7Trades, replayClient } from "../tests/fixtures/phase7-replay";

const fixture = process.argv[2] === "--fixtures";
const chainId = 8453;
const lower = (value: string) => value.toLowerCase();
const records = new Map(phase7Trades.map(row => [lower(row.hash), row]));
const expected = audit.replay.filter(row => row.transfer.some(log => log.classification === "buy" || log.classification === "sell"));
type Client = ReturnType<typeof replayClient>["client"];

function providerUrls() {
  if (process.env.AGENTRAIL_PHASE9_LIVE !== "1" || process.env.AGENTRAIL_X402_MODE !== "off") {
    throw new Error("Set AGENTRAIL_PHASE9_LIVE=1 and AGENTRAIL_X402_MODE=off for the deliberate read-only run.");
  }
  const values = [process.env.AGENTRAIL_PHASE9_RPC_A, process.env.AGENTRAIL_PHASE9_RPC_B];
  let parsed: URL[];
  try { parsed = values.map(value => new URL(value ?? "")); }
  catch { throw new Error("Provide two valid HTTPS archive RPC endpoints."); }
  if (parsed.some(url => url.protocol !== "https:" || url.username || url.password || url.hash) ||
      parsed[0].hostname === parsed[1].hostname) throw new Error("Use two independent HTTPS archive RPC hosts.");
  return values as [string, string];
}

function instrument(client: Client, counts: Record<string, number>): Client {
  return new Proxy(client, {
    get(target, property, receiver) {
      const action = Reflect.get(target, property, receiver);
      if (typeof property !== "string" || typeof action !== "function") return action;
      return (...args: unknown[]) => {
        counts[property] = (counts[property] ?? 0) + 1;
        return action.apply(target, args);
      };
    },
  });
}

async function checkProvider(label: string, url?: string) {
  let step = "chain and finalized head";
  try {
    const counts: Record<string, number> = {};
    const makeClient = (signal: AbortSignal) => instrument(url ? createBaseRpc(signal, url) : replayClient().client, counts);
    const probe = makeClient(AbortSignal.timeout(8_000));
    const [chain, head] = await Promise.all([probe.getChainId(), probe.getBlock({ blockTag: "finalized" })]);
    if (chain !== chainId || head.number === null || head.number < BigInt(Math.max(...expected.map(row => row.block))) ||
        !fixture && !head.hash) throw new Error();
    const reconcile = createReconciliationHandler(makeClient);
    const observations: unknown[] = [];
    const timings: number[] = [];
    let buys = 0;
    let sells = 0;
    for (const expectedTrade of expected) {
      step = `reviewed trade ${expectedTrade.hash}`;
      const checked = records.get(lower(expectedTrade.hash))!;
      const reference = audit.transactions.find(row => lower(row.hash) === lower(expectedTrade.hash) &&
        lower(row.wallet) === lower(expectedTrade.wallet))!;
      const expectedLog = expectedTrade.transfer.find(log => log.classification === "buy" || log.classification === "sell")!;
      const expectedUsdc = reference.walletFlows.find(flow => flow.symbol === "USDC")!;
      const expectedSwap = reference.swaps[0];
      const block = String(expectedTrade.block);
      const query = new URLSearchParams({ wallet: expectedTrade.wallet, from: block, to: block });
      const started = performance.now();
      const response = await reconcile(new Request("http://localhost/api/v1/b20/reconcile?" + query));
      timings.push(Math.round(performance.now() - started));
      if (response.status !== 200) throw new Error();
      const page = await response.json() as ReconciliationResult;
      const row = page.verifiedTrades.find(item => lower(item.transactionHash) === lower(expectedTrade.hash) &&
        item.evidence.transferLogIndex === expectedLog.index);
      const trade = row?.evidence.trade;
      if (!row || !trade || !row.evidence.receiptConfirmed || lower(row.blockHash) !== lower(checked.blockHash) ||
          row.blockNumber !== block || row.classification !== expectedLog.classification.toUpperCase() ||
          row.asset.rawQuantity !== expectedLog.amount || row.settlement?.rawQuantity !== expectedUsdc.raw ||
          trade.settlementLogIndex !== expectedUsdc.index || trade.swapLogIndex !== expectedSwap.index ||
          lower(trade.pool) !== lower(expectedSwap.pool) || lower(trade.factory) !== expectedSwap.factory?.toLowerCase()) throw new Error();
      if (row.classification === "BUY") buys++;
      else sells++;
      observations.push({ hash: row.transactionHash, block: row.blockNumber, blockHash: row.blockHash,
        side: row.classification, raw: row.asset.rawQuantity, usdc: row.settlement.rawQuantity,
        b20Log: row.evidence.transferLogIndex, usdcLog: trade.settlementLogIndex, swapLog: trade.swapLogIndex,
        pool: trade.pool, factory: trade.factory, gaps: row.evidence.gaps, timestamp: row.blockTimestamp,
        scaling: row.asset.blockEndScaling,
        scope: { page: page.coverage.window, matching: page.coverage.windowMatchingLogs,
          discarded: page.coverage.discardedLogs, next: page.pagination.next },
      });
    }
    assert.deepEqual({ buys, sells }, { buys: 4, sells: 5 });
    return { provider: label, chain, finalizedHead: head.number.toString(), buys, sells, observations, handlerReadCounts: counts, elapsedMs: timings };
  } catch {
    // The underlying exception can contain provider URLs or credentials.
    throw new Error(`${label} failed at ${step}. Inspect the provider privately. No provider URL is printed.`);
  }
}

async function main() {
  if (expected.length !== 9 || records.size !== 9) throw new Error("Expected nine checked-in audit cases.");
  const urls = fixture ? [] : providerUrls();
  const [a, b] = await Promise.all([checkProvider("A", urls[0]), checkProvider("B", urls[1])]);
  const disagreements = a.observations.flatMap((row, i) => JSON.stringify(row) === JSON.stringify(b.observations[i]) ? [] : [{
    index: i, providerA: row, providerB: b.observations[i],
  }]);
  console.log(JSON.stringify({ mode: fixture ? "offline-fixture" : "live-read-only", providerA: a, providerB: b, disagreements }, null, 2));
  if (disagreements.length) process.exitCode = 1;
}

main().catch(error => { console.error(error instanceof Error ? error.message : "Phase 9 validation failed."); process.exitCode = 1; });
