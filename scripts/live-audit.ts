import { decodeEventLog, isHash, toEventSelector, type Address, type Hash, type Log } from "viem";
import audit from "../data/routed-wallet-audit.json";
import capturedTrades from "../tests/fixtures/phase7-trades.json";
import { transferEvent, isRateLimit } from "../lib/b20/evidence";
import { settlement } from "../lib/b20/venues";
import { createBaseRpc } from "../lib/base/rpc";
import { createReconciliationHandler, type ReconciliationResult } from "../lib/reconciliation/api";
import { reconciliationPath } from "../lib/reconciliation/contract";

const lower = (value: string) => value.toLowerCase();
const byIndex = <T extends { index: number }>(a: T, b: T) => a.index - b.index;
const auditKey = ({ wallet, hash, block }: { wallet: string; hash: string; block: number }) =>
  [lower(wallet), lower(hash), block].join(":");
const manifest = new Map(audit.replay.map(row => [auditKey(row), row]));
const canonicalReferences = new Map(capturedTrades.map(row => [auditKey(row), lower(row.blockHash)]));
export const auditCases = audit.transactions.map(tx => {
  const replay = manifest.get(auditKey(tx));
  if (!replay?.transfer.length) throw new Error("Invalid checked-in audit manifest.");
  return { tx, replay };
});
type Case = typeof auditCases[number];
type Row = ReconciliationResult["verifiedTrades"][number];
type Flow = { index: number; token: string; direction: string; raw: string };

class AuditFailure extends Error {}

export function requireProviders(a?: string, b?: string): [string, string] {
  let providers: URL[];
  try { providers = [new URL(a ?? ""), new URL(b ?? "")]; }
  catch { throw new AuditFailure("two-valid-https-rpc-endpoints-required"); }
  if (providers.some(url => url.protocol !== "https:" || url.username || url.password || url.hash ||
      url.hostname === "localhost" || url.hostname.endsWith(".localhost")) ||
      providers[0].hostname.toLowerCase().replace(/\.$/, "") === providers[1].hostname.toLowerCase().replace(/\.$/, "")) {
    throw new AuditFailure("two-distinct-https-rpc-hosts-required");
  }
  return [providers[0].href, providers[1].href];
}

const readMethods = new Set(["eth_chainId", "eth_getBlockByNumber", "eth_getLogs", "eth_getTransactionReceipt",
  "eth_getTransactionByHash", "eth_call"]);
export function auditTransport(transport: typeof fetch = fetch) {
  const metrics = { requests: 0, methods: {} as Record<string, number>, httpStatuses: {} as Record<string, number>,
    transportErrors: 0, rpcErrors: 0, rateLimits: 0, elapsedMs: [] as number[] };
  const checkedFetch: typeof fetch = async (input, init) => {
    if (metrics.rateLimits) throw new AuditFailure("provider-rate-limited");
    const method: unknown = JSON.parse(String(init?.body)).method;
    if (typeof method !== "string" || !readMethods.has(method)) throw new AuditFailure("rpc-method-not-allowed");
    metrics.requests++;
    metrics.methods[method] = (metrics.methods[method] ?? 0) + 1;
    const started = performance.now();
    try {
      const response = await transport(input, init);
      metrics.httpStatuses[response.status] = (metrics.httpStatuses[response.status] ?? 0) + 1;
      if (response.status === 429) metrics.rateLimits++;
      return response;
    } catch (error) {
      metrics.transportErrors++;
      throw error;
    } finally { metrics.elapsedMs.push(Math.round(performance.now() - started)); }
  };
  function client(signal: AbortSignal, url: string) {
    const base = createBaseRpc(signal, url, checkedFetch);
    return new Proxy(base, {
      get(target, name, receiver) {
        const action = Reflect.get(target, name, receiver);
        if (typeof action !== "function") return action;
        return async (...args: unknown[]) => {
          try { return await action.apply(target, args); }
          catch (error) {
            metrics.rpcErrors++;
            if (isRateLimit(error) && !metrics.rateLimits) metrics.rateLimits++;
            throw error;
          }
        };
      },
    });
  }
  return { client, metrics, checkedFetch };
}

function normalized(row: Row) {
  return { hash: lower(row.transactionHash), blockHash: lower(row.blockHash), block: row.blockNumber,
    timestamp: row.blockTimestamp, index: row.evidence.transferLogIndex, symbol: row.asset.symbol,
    raw: row.asset.rawQuantity, classification: row.classification, receiptConfirmed: row.evidence.receiptConfirmed,
    from: lower(row.evidence.from), to: lower(row.evidence.to),
    usdc: row.settlement?.rawQuantity ?? null, settlementIndex: row.evidence.trade?.settlementLogIndex ?? null,
    swapIndex: row.evidence.trade?.swapLogIndex ?? null, pool: row.evidence.trade?.pool.toLowerCase() ?? null,
    factory: row.evidence.trade?.factory.toLowerCase() ?? null, scaling: row.asset.blockEndScaling,
    gaps: [...row.evidence.gaps].sort() };
}
const classification = { buy: "BUY", sell: "SELL", transfer: "TRANSFER_ONLY", unclassified: "UNCLASSIFIED" } as const;

export function validateCase({ tx, replay }: Case, rows: Row[], blockHash: Hash, flows: Flow[]) {
  const observations = rows.map(normalized).sort(byIndex);
  const reference = canonicalReferences.get(auditKey(tx));
  if (reference && reference !== lower(blockHash)) throw new AuditFailure("captured-block-hash-mismatch");
  if (observations.some(row => row.blockHash !== lower(blockHash) || row.block !== String(tx.block))) {
    throw new AuditFailure("window-block-mismatch");
  }
  const matching = observations.filter(row => row.hash === lower(tx.hash));
  if (matching.length !== replay.transfer.length) throw new AuditFailure("reviewed-transfer-coverage-mismatch");
  const nativeUsdc = (flow: Flow) => lower(flow.token) === lower(settlement.address);
  const expectedUsdc = tx.walletFlows.filter(nativeUsdc).map(({ index, token, direction, raw }) =>
    ({ index, token: lower(token), direction, raw })).sort(byIndex);
  const walletFlows = [...flows].sort(byIndex);
  if (JSON.stringify(walletFlows.filter(nativeUsdc)) !== JSON.stringify(expectedUsdc)) throw new AuditFailure("reviewed-usdc-flow-mismatch");
  if (tx.walletFlows.some(expected => !walletFlows.some(actual => actual.index === expected.index &&
      actual.token === lower(expected.token) && actual.direction === expected.direction && actual.raw === expected.raw))) {
    throw new AuditFailure("reviewed-token-flow-mismatch");
  }
  for (const expected of replay.transfer) {
    const kind = classification[expected.classification as keyof typeof classification];
    const actual = matching.find(row => row.index === expected.index);
    if (!kind || !actual || !actual.receiptConfirmed || actual.blockHash !== lower(blockHash) || actual.block !== String(tx.block) ||
        actual.symbol !== expected.asset || actual.raw !== expected.amount || actual.classification !== kind) {
      throw new AuditFailure("reviewed-classification-or-quantity-mismatch");
    }
    if (kind === "BUY" || kind === "SELL") {
      const [swap] = tx.swaps;
      const [usdc] = expectedUsdc;
      if (!swap?.factory || !usdc || actual.usdc !== usdc.raw || actual.settlementIndex !== usdc.index ||
          actual.pool !== lower(swap.pool) || actual.factory !== lower(swap.factory) || actual.swapIndex !== swap.index) {
        throw new AuditFailure("reviewed-settlement-mismatch");
      }
    } else if (actual.usdc !== null) throw new AuditFailure("unsupported-trade-settlement");
  }
  return { blockHash: lower(blockHash), observations, walletFlows, reviewed: matching.length,
    buys: matching.filter(row => row.classification === "BUY").length,
    sells: matching.filter(row => row.classification === "SELL").length };
}

const transferSelector = toEventSelector(transferEvent);
export function tokenFlows(logs: Log[], wallet: Address) {
  const flows: Flow[] = [];
  for (const log of logs) {
    if (log.topics[0]?.toLowerCase() !== transferSelector) continue;
    const token = lower(log.address);
    if (log.logIndex === null || log.topics.length !== 3 || log.data.length !== 66) {
      if (token === lower(settlement.address)) throw new AuditFailure("malformed-usdc-transfer");
      continue;
    }
    const { args } = decodeEventLog({ abi: [transferEvent], topics: log.topics, data: log.data });
    if (lower(args.from) === lower(wallet)) flows.push({ index: log.logIndex, token, direction: "out", raw: String(args.value) });
    else if (lower(args.to) === lower(wallet)) flows.push({ index: log.logIndex, token, direction: "in", raw: String(args.value) });
  }
  return flows;
}

export async function collectWindow(request: (query: URLSearchParams) => Promise<ReconciliationResult>,
  wallet: string, block: number) {
  const query = new URLSearchParams({ wallet, from: String(block), to: String(block) });
  const rows: Row[] = [];
  let windowCount: number | undefined;
  for (let page = 0; page < 4; page++) {
    const result = await request(new URLSearchParams(query));
    const pageRows = [...result.verifiedTrades, ...result.transferOnly, ...result.unclassified];
    const coverage = result.coverage;
    if (!coverage.pageEvidenceComplete || coverage.discardedLogs !== 0 || coverage.rowsWithEvidenceGaps !== 0 ||
        coverage.window.from !== String(block) || coverage.window.to !== String(block) ||
        coverage.pageRows !== pageRows.length ||
        (windowCount !== undefined && windowCount !== coverage.windowMatchingLogs) ||
        pageRows.some(row => !row.evidence.receiptConfirmed || row.evidence.gaps.length)) {
      throw new AuditFailure("incomplete-window-evidence");
    }
    windowCount = coverage.windowMatchingLogs;
    rows.push(...pageRows);
    const next = result.pagination.next;
    if (!next) {
      const keys = new Set(rows.map(row => lower(row.blockHash) + ":" + row.evidence.transferLogIndex));
      if (windowCount !== rows.length || keys.size !== rows.length) throw new AuditFailure("window-count-or-duplicate-mismatch");
      return rows;
    }
    if (next.end !== String(block) || next.offset !== rows.length || !next.windowFingerprint ||
        !/^[a-f0-9]{64}$/.test(next.windowFingerprint)) throw new AuditFailure("invalid-window-continuation");
    query.set("end", next.end);
    query.set("offset", String(next.offset));
    query.set("windowFingerprint", next.windowFingerprint);
  }
  throw new AuditFailure("validation-window-page-budget-exceeded");
}

export function summarizeLatency(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (n: number) => sorted[Math.ceil(sorted.length * n) - 1] ?? null;
  return { samples: sorted.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95), maxMs: sorted.at(-1) ?? null };
}

async function checkProvider(label: string, url: string, fetchFn?: typeof fetch) {
  const transport = auditTransport(fetchFn);
  const { metrics } = transport;
  const latency: number[] = [];
  const statuses: Record<number, number> = {};
  const results: ReturnType<typeof validateCase>[] = [];
  let failure: { check: string; code: string } | null = null;
  let current = "chain-and-finalized-head";
  let head: string | null = null;
  let chain: number | null = null;
  let lastRequest: number | undefined;
  let apiRateLimits = 0;
  try {
    const probe = transport.client(AbortSignal.timeout(10_000), url);
    chain = await probe.getChainId();
    if (chain !== 8453) throw new AuditFailure("wrong-chain");
    const finalized = await probe.getBlock({ blockTag: "finalized" });
    if (finalized.number === null || !isHash(finalized.hash ?? "") ||
        finalized.number < BigInt(Math.max(...auditCases.map(({ tx }) => tx.block)))) throw new AuditFailure("finalized-head-too-low-or-missing");
    head = String(finalized.number);
    const handle = createReconciliationHandler(signal => transport.client(signal, url));
    for (const sample of auditCases) {
      const { tx } = sample;
      current = tx.hash;
      const rows = await collectWindow(async query => {
        if (lastRequest !== undefined) await new Promise(resolve => setTimeout(resolve, Math.max(0, 2600 - (performance.now() - lastRequest!))));
        lastRequest = performance.now();
        const response = await handle(new Request("http://localhost" + reconciliationPath + "?" + query));
        latency.push(Math.round(performance.now() - lastRequest));
        statuses[response.status] = (statuses[response.status] ?? 0) + 1;
        if (response.headers.has("payment-required")) throw new AuditFailure("unexpected-payment-gate");
        if (response.status !== 200) {
          const body = await response.json();
          if (response.status === 429) apiRateLimits++;
          const known = ["UPSTREAM_LIMITED", "REQUEST_TIMEOUT", "WINDOW_CHANGED", "WINDOW_TOO_DENSE"];
          throw new AuditFailure(known.includes(body.error?.code) ? body.error.code : "reconciliation-http-" + response.status);
        }
        if (metrics.rateLimits) throw new AuditFailure("provider-rate-limited");
        return await response.json();
      }, tx.wallet, tx.block);
      const receipt = await transport.client(AbortSignal.timeout(6_000), url).getTransactionReceipt({ hash: tx.hash as Hash });
      const blockHash = rows.find(row => lower(row.transactionHash) === lower(tx.hash))?.blockHash;
      if (!blockHash || !isHash(blockHash) || receipt.status !== "success" || lower(receipt.transactionHash) !== lower(tx.hash) ||
          receipt.blockNumber !== BigInt(tx.block) || lower(receipt.blockHash) !== lower(blockHash)) throw new AuditFailure("missing-or-inconsistent-reviewed-receipt");
      let last = -1;
      for (const log of receipt.logs) {
        if (log.removed || log.logIndex === null || !Number.isSafeInteger(log.logIndex) || log.logIndex <= last ||
            log.blockNumber !== receipt.blockNumber || log.blockHash?.toLowerCase() !== lower(blockHash) ||
            log.transactionHash?.toLowerCase() !== lower(tx.hash)) throw new AuditFailure("inconsistent-reviewed-receipt-logs");
        last = log.logIndex;
      }
      results.push(validateCase(sample, rows, blockHash, tokenFlows(receipt.logs, tx.wallet as Address)));
    }
  } catch (error) {
    failure = { check: current, code: metrics.rateLimits || isRateLimit(error) ? "provider-rate-limited" :
      error instanceof AuditFailure ? error.message : "provider-read-failed" };
  }
  const { elapsedMs, ...requests } = metrics;
  return { provider: label, chain, finalizedHead: head, failure, transactionsChecked: results.length,
    buys: results.reduce((sum, result) => sum + result.buys, 0), sells: results.reduce((sum, result) => sum + result.sells, 0),
    rpc: { ...requests, latency: summarizeLatency(elapsedMs) }, api: { statuses, rateLimits: apiRateLimits, latency: summarizeLatency(latency) }, results };
}

export function compareProviderEvidence(a: unknown[], b: unknown[]) {
  return auditCases.flatMap(({ tx }, i) =>
    i < Math.min(a.length, b.length) && JSON.stringify(a[i]) !== JSON.stringify(b[i]) ? [tx.hash] : []);
}

export async function runLiveAudit(urls: [string, string], fixture?: typeof fetch) {
  const [a, b] = await Promise.all([checkProvider("A", urls[0], fixture), checkProvider("B", urls[1], fixture)]);
  const disagreements = compareProviderEvidence(a.results, b.results);
  const passed = [a, b].every(provider => !provider.failure && provider.transactionsChecked === 24 &&
    provider.buys === 4 && provider.sells === 5 && provider.rpc.transportErrors === 0 && provider.rpc.rpcErrors === 0) &&
    disagreements.length === 0;
  return { source: fixture ? "injected-fixture" : "live-base-rpc", passed,
    expectedTrades: 9, expectedTransactions: 24, wallets: new Set(auditCases.map(({ tx }) => lower(tx.wallet))).size,
    providers: [a, b], disagreements };
}
