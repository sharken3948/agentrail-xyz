import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { proofReportApi, proofReportGenerate, proofReportVerify, proofSampleWallet } from "../lib/proof-reports/contract";
import { phase7Trades, replayFetch } from "./fixtures/phase7-replay";

type ConsumerResult = {
  verifiedTrades: number;
  traversalComplete: boolean;
  measurements: Record<string, { elapsedMs: number; responseBytes: number }>;
};
type ConsumerMessage = { result: ConsumerResult } | { error: string } |
  { path: string; method: string; headers?: HeadersInit; body?: string };

test("independent process consumes real route handlers and rejects tampered evidence", { timeout: 120_000 }, async t => {
  const index = process.cwd();
  const root = await mkdtemp(join(tmpdir(), "agentrail-proof-consumer-"));
  const methods: string[] = [];
  const rpcBefore = process.env.BASE_RPC_URL;
  process.env.BASE_RPC_URL = "http://phase7-fixture.invalid";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = replayFetch([], methods);
  process.chdir(root);
  t.after(async () => {
    process.chdir(index);
    globalThis.fetch = originalFetch;
    if (rpcBefore === undefined) delete process.env.BASE_RPC_URL;
    else process.env.BASE_RPC_URL = rpcBefore;
    await rm(root, { recursive: true, force: true });
  });
  const generate = (await import("../app/api/v1/proof-reports/generate/route")).POST;
  const retrieve = (await import("../app/api/v1/proof-reports/[hash]/route")).GET;
  const verify = (await import("../app/api/v1/proof-reports/verify/route")).POST;
  const selected = phase7Trades.find(trade => trade.wallet.toLowerCase() === proofSampleWallet.toLowerCase())!;
  const liveBlock = String(selected.block);
  // Warm viem's lazily loaded actions before timing a production scan with a real deadline.
  const { createBaseRpc } = await import("../lib/base/rpc");
  const { collectWalletPerformance } = await import("../lib/performance/server");
  const signal = new AbortController().signal;
  const client = createBaseRpc(signal);
  assert.equal(await client.getChainId(), 8453);
  const warmup = await collectWalletPerformance(client, selected.wallet, { from: liveBlock, to: liveBlock }, signal);
  assert.equal(warmup.status, "ready");
  assert.equal(warmup.report.observations[0].executionFee, null);
  assert.equal(warmup.report.observations[0].l1Fee, null);
  methods.length = 0;
  const samples: { rpcMethods: string[]; cpuMs: number }[] = [];

  async function route(message: Extract<ConsumerMessage, { path: string }>) {
    const request = new Request("http://proof-consumer.invalid" + message.path, message);
    const start = process.cpuUsage();
    const calls = methods.length;
    const result = message.path === proofReportGenerate ? await generate(request) :
      message.path === proofReportVerify ? await verify(request) :
      await retrieve(request, { params: Promise.resolve({ hash: message.path.slice(proofReportApi.length + 1) }) });
    const cpu = process.cpuUsage(start);
    samples.push({ rpcMethods: methods.slice(calls), cpuMs: (cpu.user + cpu.system) / 1000 });
    return { status: result.status, headers: Object.fromEntries(result.headers), body: await result.text() };
  }

  async function consume(query: { source: string; wallet: string; from?: string; to?: string }) {
    return new Promise<ConsumerResult>((resolve, reject) => {
      const child = fork(join(index, "tests/fixtures/proof-consumer-transport.mjs"), [JSON.stringify(query)], { execArgv: [] });
      child.on("error", reject);
      child.on("exit", code => reject(new Error(`Consumer exited without a result (${code}).`)));
      child.on("message", (message: ConsumerMessage) => {
        if ("result" in message) return resolve(message.result);
        if ("error" in message) return reject(new Error(message.error + "\nRPC fixture calls: " + methods.join(", ")));
        void route(message).then(value => child.send(value)).catch(error => { child.kill(); reject(error); });
      });
    });
  }
  const audit = await consume({ source: "audit", wallet: proofSampleWallet });
  const live = await consume({ source: "live", wallet: selected.wallet, from: liveBlock, to: liveBlock });
  const emptyBlock = String(selected.block - 1);
  const empty = await consume({ source: "live", wallet: selected.wallet, from: emptyBlock, to: emptyBlock });
  assert.equal(audit.verifiedTrades, 2);
  assert.equal(audit.traversalComplete, false);
  assert.equal(live.verifiedTrades, 1);
  assert.equal(empty.verifiedTrades, 0);
  assert(live.traversalComplete && empty.traversalComplete);
  assert.equal(samples.length, 12);
  for (const [i, sample] of samples.entries()) {
    if (i === 4) assert.deepEqual(sample.rpcMethods.toSorted(), [
      "eth_call", "eth_call", "eth_call", "eth_call", "eth_call", "eth_chainId", "eth_getBlockByNumber", "eth_getBlockByNumber",
      "eth_getLogs", "eth_getLogs", "eth_getLogs", "eth_getLogs", "eth_getTransactionByHash", "eth_getTransactionReceipt",
    ]);
    else if (i === 8) assert.deepEqual(sample.rpcMethods.toSorted(), [
      "eth_chainId", "eth_getBlockByNumber", "eth_getLogs", "eth_getLogs", "eth_getLogs", "eth_getLogs",
    ]);
    else assert.deepEqual(sample.rpcMethods, []);
  }
  const spec = JSON.parse(await readFile(join(index, "public/openapi/proof-reports-v1.json"), "utf8"));
  assert.equal(spec.openapi, "3.1.0");
  assert.deepEqual(Object.keys(spec.paths).sort(), [proofReportGenerate, proofReportVerify, proofReportApi + "/{hash}"].sort());
  t.diagnostic(JSON.stringify({ evidence: "IPC transport, local Phase 7 fixture, no upstream RPC traffic",
    audit: audit.measurements, live: live.measurements, empty: empty.measurements,
    processCpuMsDuringHandlers: samples.map(row => +row.cpuMs.toFixed(2)),
    rpcRequestsPerStep: samples.map(row => row.rpcMethods.length) }));
});
