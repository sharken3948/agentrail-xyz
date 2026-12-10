import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, type Address, type Hash, type Log } from "viem";
import { GET, OPTIONS, POST } from "../app/api/v1/b20/reconcile/route";
import audit from "../data/routed-wallet-audit.json";
import { b20Assets } from "../lib/b20/assets";
import { pageSize, scanB20, transferEvent } from "../lib/b20/evidence";
import { erc20Abi } from "../lib/b20/trade-logs";
import { createReconciliationHandler, methodNotAllowed, type ReconciliationResult } from "../lib/reconciliation/api";
import { pilotLimits, reconciliationPath } from "../lib/reconciliation/contract";
import { phase7Trades, replayClient, replayFetch } from "./fixtures/phase7-replay";

const wallet = "0x0000000000000000000000000000000000000011";
const counterparty = "0x0000000000000000000000000000000000000022";
const asset = b20Assets[0];
const hash = (value: number): Hash => `0x${value.toString(16).padStart(64, "0")}`;
const raw = BigInt("900719925474099301");
const block = BigInt(6000);

function request(overrides: Record<string, string> = {}) {
  return new Request(`https://agentrail.invalid${reconciliationPath}?${new URLSearchParams({
    wallet, from: "6000", to: "6000", ...overrides,
  })}`);
}

type Client = ReturnType<typeof replayClient>["client"];
function mockClient(options: {
  count?: number; receiptError?: boolean; unsupported?: boolean; badLog?: boolean; conflictingLog?: boolean;
  logOrder?: (logs: Log[]) => Log[]; secondAsset?: Address;
} = {}) {
  const logs = Array.from({ length: options.count ?? 1 }, (_, index): Log => ({
    address: index % 2 && options.secondAsset ? options.secondAsset : asset.address,
    blockNumber: block, blockHash: hash(5000),
    logIndex: index, removed: false, transactionHash: hash(index + 1), transactionIndex: index,
    topics: encodeEventTopics({ abi: [transferEvent], eventName: "Transfer",
      args: { from: wallet, to: counterparty } }) as Log["topics"],
    data: encodeAbiParameters([{ type: "uint256" }], [raw]),
  }));
  const input = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [counterparty, raw] });
  const reads = { scans: 0, receipts: 0, address: [] as (Address | Address[])[] };
  const target = (tx: Hash) => options.unsupported ? counterparty : logs.find(log => log.transactionHash === tx)?.address;
  const client = {
    async getChainId() { return 8453; },
    async getBlock(params: { blockTag?: string }) {
      if (params.blockTag === "finalized") return { number: block };
      return { number: block, hash: hash(5000), timestamp: BigInt(1780000000) };
    },
    async getLogs(params: { address: Address | Address[]; fromBlock: bigint; toBlock: bigint; args: { from?: Address } }) {
      reads.scans++;
      reads.address.push(params.address);
      if (!params.args.from || params.fromBlock > block || params.toBlock < block) return [];
      const matching = logs.filter(log => [params.address].flat().includes(log.address));
      if (matching.length && options.badLog) return [...matching, { ...matching[0], data: "0x" }];
      if (matching.length && options.conflictingLog) return [...matching, { ...matching[0], transactionHash: hash(99) }];
      return options.logOrder?.(matching) ?? matching;
    },
    async getTransactionReceipt({ hash: tx }: { hash: Hash }) {
      reads.receipts++;
      if (options.receiptError) throw new Error("private-provider-url");
      return { transactionHash: tx, blockHash: hash(5000), blockNumber: block, from: wallet, to: target(tx),
        status: "success", logs: logs.filter(log => log.transactionHash === tx) };
    },
    async getTransaction({ hash: tx }: { hash: Hash }) {
      return { hash: tx, blockHash: hash(5000), blockNumber: block, from: wallet, to: target(tx), value: BigInt(0), input };
    },
    async readContract({ functionName }: { functionName: string }) {
      return functionName === "decimals" ? 8 : BigInt("1000000000000000000");
    },
  } as unknown as Client;
  return { client, reads };
}

async function assertError(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.equal(body.version, "v1");
  assert.equal(body.error.code, code);
  assert.match(body.error.message, /\S/);
  assert.doesNotMatch(JSON.stringify(body), /private-provider-url/);
}

test("rejects malformed, duplicate and unknown query fields before starting RPC", async () => {
  const handler = createReconciliationHandler(() => assert.fail("invalid query consumed RPC"));
  const invalidQueries: Record<string, string>[] = [
    { wallet: "0x0000000000000000000000000000000000000000" }, { wallet: "0x1234" },
    { wallet: " 0x0000000000000000000000000000000000000011" }, { from: "" }, { from: "06000" },
    { from: "6001" }, { from: "1000" }, { to: "1e4" }, { to: "9".repeat(15) },
    { asset: "ETH" }, { asset: "" }, { end: "6000" }, { end: "6000", offset: "11" },
    { end: "6000", offset: "2048" }, { end: "5999", offset: "0" }, { extra: "anything" },
    { windowFingerprint: "f".repeat(64) }, { end: "6000", offset: "0", windowFingerprint: "f".repeat(64) },
    { end: "6000", offset: "12", windowFingerprint: "not-a-fingerprint" },
    { wallet: "a".repeat(600) },
  ];
  for (const override of invalidQueries) await assertError(await handler(request(override)), 400, "INVALID_QUERY");
  await assertError(await handler(new Request(request().url + "&wallet=" + wallet)), 400, "INVALID_QUERY");
  const method = methodNotAllowed();
  assert.equal(method.headers.get("allow"), "GET, OPTIONS");
  await assertError(method, 405, "METHOD_NOT_ALLOWED");
});

test("checks Base chain and finalized head before reading transfer logs", async () => {
  const { client, reads } = mockClient();
  await assertError(await createReconciliationHandler(() => ({ ...client, getChainId: async () => 1 }))(request()), 503, "UPSTREAM_UNAVAILABLE");
  const handler = createReconciliationHandler(() => client);
  await assertError(await handler(request({ to: "6001" })), 422, "BLOCK_NOT_FINALIZED");
  assert.equal(reads.scans, 0);
});

test("filters at RPC, preserves precision, and paginates within and beyond a window", async () => {
  const { client, reads } = mockClient({ count: pageSize + 1 });
  const handler = createReconciliationHandler(() => client);
  const query = { from: "5500", asset: asset.symbol.toLowerCase() };
  const firstResponse = await handler(request(query));
  assert.equal(firstResponse.status, 200);
  assert.equal(firstResponse.headers.get("access-control-allow-origin"), "*");
  const first: ReconciliationResult = await firstResponse.json();
  assert.deepEqual(reads.address, [asset.address, asset.address]);
  assert.equal(reads.receipts, pageSize);
  assert.deepEqual(first.coverage.window, { from: "5501", to: "6000" });
  assert.deepEqual(first.coverage.assets, [asset]);
  assert.equal(first.coverage.windowMatchingLogs, pageSize + 1);
  assert.equal(first.coverage.pageEvidenceComplete, true);
  assert.equal(first.coverage.providerLogCompleteness, "unknown");
  assert.equal(first.verifiedTrades.length + first.unclassified.length, 0);
  assert.equal(first.transferOnly.length, pageSize);
  assert.equal(first.transferOnly[0].asset.rawQuantity, String(raw));
  assert.equal(first.transferOnly[0].asset.blockEndScaling?.shares, "9007199254.74099301");
  assert.equal(first.transferOnly[0].settlement, null);
  const next = first.pagination.next!;
  assert.equal(next.end, "6000");
  assert.equal(next.offset, pageSize);
  assert.match(next.windowFingerprint!, /^[a-f0-9]{64}$/);
  const second: ReconciliationResult = await (await handler(request({ ...query, asset: asset.address,
    end: next.end, offset: String(next.offset), windowFingerprint: next.windowFingerprint! }))).json();
  assert.equal(second.transferOnly.length, 1);
  const indices = [...first.transferOnly, ...second.transferOnly].map(row => row.evidence.transferLogIndex);
  assert.deepEqual(indices, Array.from({ length: pageSize + 1 }, (_, index) => pageSize - index));
  assert.deepEqual(second.pagination.next, { end: "5500", offset: 0 });
  const last: ReconciliationResult = await (await handler(request({ ...query, end: "5500", offset: "0" }))).json();
  assert.equal(last.coverage.pageRows, 0);
  assert.equal(last.pagination.next, null);
  await assertError(await handler(request({ ...query, end: "6000", offset: String(pageSize * 2) })), 400, "INVALID_CURSOR");
});

test("detects a changed provider log set before reusing a same-window offset", async () => {
  let omitNewest = false;
  const { client, reads } = mockClient({ count: pageSize + 2,
    logOrder: logs => omitNewest ? logs.slice(0, -1) : [...logs].reverse(),
  });
  const handler = createReconciliationHandler(() => client);
  const first: ReconciliationResult = await (await handler(request())).json();
  const { end, offset, windowFingerprint } = first.pagination.next!;
  omitNewest = true;
  // The legacy offset still works mechanically, but misses the row that moved before it.
  const legacy: ReconciliationResult = await (await handler(request({ end, offset: String(offset) }))).json();
  assert.deepEqual(legacy.transferOnly.map(row => row.evidence.transferLogIndex), [0]);
  const previousReads = reads.receipts;
  await assertError(await handler(request({ end, offset: String(offset), windowFingerprint: windowFingerprint! })), 409, "WINDOW_CHANGED");
  assert.equal(reads.receipts, previousReads);
});

test("asset-filtered traversal matches the corresponding subset of a stable multi-asset window", async () => {
  const otherAsset = b20Assets.at(-1)!;
  const { client } = mockClient({
    count: (pageSize + 1) * 2, secondAsset: otherAsset.address, logOrder: logs => logs.reverse(),
  });
  const handler = createReconciliationHandler(() => client);
  async function collect(overrides: Record<string, string>) {
    const rows: ReconciliationResult["transferOnly"] = [];
    let params = overrides;
    for (let page = 0; page < 3; page++) {
      const response = await handler(request(params));
      assert.equal(response.status, 200);
      const body: ReconciliationResult = await response.json();
      rows.push(...body.transferOnly);
      const next = body.pagination.next;
      if (!next) return rows;
      params = { ...overrides, end: next.end, offset: String(next.offset), windowFingerprint: next.windowFingerprint! };
    }
    assert.fail("Expected no more than three pages.");
  }
  const all = await collect({});
  const filtered = await collect({ asset: otherAsset.symbol });
  assert.equal(all.length, (pageSize + 1) * 2);
  assert.equal(filtered.length, pageSize + 1);
  assert.deepEqual(filtered, all.filter(row => row.asset.address === otherAsset.address));
  assert.equal(new Set(all.map(row => `${row.blockHash}:${row.evidence.transferLogIndex}`)).size, all.length);
});

test("reports unclassified routes and partial evidence without exposing provider errors", async () => {
  const { client } = mockClient({ receiptError: true, badLog: true });
  const response = await createReconciliationHandler(() => client)(request());
  const body: ReconciliationResult = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.verifiedTrades.length + body.transferOnly.length, 0);
  assert.equal(body.unclassified.length, 1);
  assert.equal(body.unclassified[0].settlement, null);
  assert.equal(body.unclassified[0].evidence.receiptConfirmed, false);
  assert(body.unclassified[0].evidence.gaps.includes("RECEIPT_MATCH_UNAVAILABLE"));
  assert.equal(body.coverage.discardedLogs, 1);
  assert.equal(body.coverage.pageEvidenceComplete, false);
  assert(body.warnings.some(warning => warning.code === "INCOMPLETE_DATA"));
  assert.doesNotMatch(JSON.stringify(body), /private-provider-url/);

  const unsupported = mockClient({ unsupported: true });
  const unsupportedBody: ReconciliationResult = await (await createReconciliationHandler(() => unsupported.client)(request())).json();
  assert.equal(unsupportedBody.unclassified[0].classification, "UNCLASSIFIED");
  assert.equal(unsupportedBody.coverage.pageEvidenceComplete, true);
  assert(unsupportedBody.warnings.some(warning => warning.code === "LIMITED_ROUTE_COVERAGE"));
});

test("discards conflicting entries at the same block hash and log index", async () => {
  const { client, reads } = mockClient({ conflictingLog: true });
  const handler = createReconciliationHandler(() => client);
  const response = await handler(request());
  assert.equal(response.status, 200);
  const body: ReconciliationResult = await response.json();
  assert.equal(body.coverage.discardedLogs, 2);
  assert.equal(body.coverage.pageRows, 0);
  assert.equal(body.coverage.pageEvidenceComplete, false);
  assert.equal(reads.receipts, 0);
});

test("upstream scan errors, deadlines and dense windows fail closed", async () => {
  const { client, reads } = mockClient();
  for (const [cause, code] of [
    [new Error("private-provider-url"), "UPSTREAM_UNAVAILABLE"],
    [Object.assign(new Error("private-provider-url"), { status: 429 }), "UPSTREAM_LIMITED"],
  ] as const) {
    const handler = createReconciliationHandler(() => ({ ...client, getLogs: async () => { throw cause; } }));
    await assertError(await handler(request()), 503, code);
  }
  assert.equal(reads.receipts, 0);
  const deadline = createReconciliationHandler(signal => ({ ...client, getChainId: () =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
  }), { requestTimeoutMs: 5 });
  await assertError(await deadline(request()), 504, "REQUEST_TIMEOUT");

  const dense = mockClient({ count: pilotLimits.maxLogsPerWindow + 1 });
  await assertError(await createReconciliationHandler(() => dense.client)(request()), 422, "WINDOW_TOO_DENSE");
  assert.equal(dense.reads.receipts, 0);
});

test("bounds instance-wide rate and concurrent work, and releases completed slots", async () => {
  let time = 0;
  const { client } = mockClient();
  const handler = createReconciliationHandler(() => client, { now: () => time });
  for (let i = 0; i < pilotLimits.requestsPerMinute; i++) assert.equal((await handler(request())).status, 200);
  const limited = await handler(request());
  assert.equal(limited.headers.get("retry-after"), "60");
  await assertError(limited, 429, "RATE_LIMITED");
  time = 60_000;
  assert.equal((await handler(request())).status, 200);

  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const concurrent = createReconciliationHandler(() => ({ ...client, async getChainId() { await gate; return 8453; } }));
  const pending = Array.from({ length: pilotLimits.concurrentRequests }, () => concurrent(request()));
  try {
    await assertError(await concurrent(request()), 429, "RATE_LIMITED");
  } finally {
    release();
  }
  assert((await Promise.all(pending)).every(response => response.ok));
  assert.equal((await concurrent(request())).status, 200);
});

test("rate limits are isolated per handler and independent of wall-clock jumps", async context => {
  const { client } = mockClient();
  const handler = createReconciliationHandler(() => client);
  for (let i = 0; i < pilotLimits.requestsPerMinute; i++) assert.equal((await handler(request())).status, 200);
  context.mock.method(Date, "now", () => 4_000_000_000_000);
  await assertError(await handler(request()), 429, "RATE_LIMITED");
  const separateInstance = createReconciliationHandler(() => client);
  assert.equal((await separateInstance(request())).status, 200);
});

test("the HTTP route replays all nine Base trades and matches the Phase 7 audit and wallet scanner", async context => {
  const { client, calls } = replayClient();
  const methods: string[] = [];
  context.mock.method(globalThis, "fetch", replayFetch(calls, methods));
  assert.equal(OPTIONS().status, 204);
  await assertError(POST(), 405, "METHOD_NOT_ALLOWED");
  const expected = audit.replay.filter(row => row.transfer.some(log => log.classification === "buy" || log.classification === "sell"));
  assert.equal(expected.length, 9);
  assert.equal(phase7Trades.length, expected.length);
  const counts = { BUY: 0, SELL: 0 };
  for (const item of expected) {
    const from = String(item.block);
    const response = await GET(request({ wallet: item.wallet, from, to: from }));
    assert.equal(response.status, 200);
    const body: ReconciliationResult = await response.json();
    assert.equal(body.verifiedTrades.length, 1);
    assert.equal(body.unclassified.length + body.transferOnly.length, 0);
    const observed = body.verifiedTrades[0];
    const proof = observed.evidence.trade!;
    assert.equal(observed.transactionHash, item.hash);
    assert.equal(observed.blockNumber, from);
    assert.equal(observed.classification, item.transfer[0].classification.toUpperCase());
    assert.equal(observed.asset.rawQuantity, item.transfer[0].amount);
    assert.equal(observed.evidence.transferLogIndex, item.transfer[0].index);
    assert.equal(observed.reason, item.transfer[0].reason);
    const chainExample = audit.transactions.find(tx => tx.hash === item.hash)!;
    const settlement = chainExample.walletFlows.find(flow => flow.symbol === "USDC")!;
    assert(settlement, `missing settlement reference for ${item.hash}`);
    assert.equal(observed.settlement?.rawQuantity, settlement.raw);
    assert.equal(proof.settlementLogIndex, settlement.index);
    assert.equal(proof.swapLogIndex, chainExample.swaps[0].index);
    assert(observed.evidence.receiptConfirmed);

    const walletEvidence = await scanB20(client, item.wallet as Address, { from, to: from });
    assert.equal(walletEvidence.status, "ok");
    const uiRow = walletEvidence.rows.find(row => row.hash === item.hash)!;
    assert.equal(uiRow.logIndex, observed.evidence.transferLogIndex);
    assert.equal(uiRow.classification.kind.toUpperCase(), observed.classification);
    assert.equal(uiRow.classification.reason, observed.reason);
    assert.equal(body.coverage.pageEvidenceComplete, false);
    assert(observed.evidence.gaps.includes("BLOCK_END_SCALING_UNAVAILABLE"));
    assert(observed.classification === "BUY" || observed.classification === "SELL");
    counts[observed.classification]++;
  }
  assert.deepEqual(counts, { BUY: 4, SELL: 5 });
  assert.equal(methods.filter(method => method === "eth_getLogs").length, 36);
  assert.equal(methods.filter(method => method === "eth_getTransactionReceipt").length, 9);
  assert.equal(calls.filter(call => call.functionName === "getPool").length, 18);
  assert(calls.every(call => call.requireCanonical && phase7Trades.some(trade => trade.blockHash === call.blockHash)));
});
