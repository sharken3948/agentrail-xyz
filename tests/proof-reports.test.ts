import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Address } from "viem";
import { auditedWallets, lookupAuditedPerformance } from "../lib/performance/audit";
import { collectWalletPerformance } from "../lib/performance/server";
import { auditTradeReportHref } from "../lib/proof-reports/audit-scope";
import { createProofReportHandler, exportProofReport } from "../lib/proof-reports/http";
import { canonicalReportJson, generateProofReport, reportDigest, verifyProofReport, type ProofReport } from "../lib/proof-reports/report";
import { createProofReportStore } from "../lib/proof-reports/store";
import { phase7Trades, replayClient } from "./fixtures/phase7-replay";

const wallet = "0x03a76CD88814C9fcF57d12D7C1c0E2969E613e31";
const mixed = "0xF535DE8094b96da845C0f10D34758f09466b75Be";
const generatedAt = "2026-11-19T00:00:00.000Z";
const source = "audit";
function example(address: Address = wallet) {
  const { scope, observations } = lookupAuditedPerformance(address)!;
  return generateProofReport({ wallet: address, scope, observations, generatedAt });
}

test("reviewed audit evidence yields deterministic portable JSON and exact settlement", () => {
  const data = lookupAuditedPerformance(wallet)!;
  const envelope = example();
  assert.equal(envelope.report.performance.buys, 1);
  assert.equal(envelope.report.performance.sells, 1);
  assert.equal(envelope.report.performance.grossUsdcRaw, "326746947");
  assert.equal(envelope.report.snapshot.latestObservedBlock, "59114018");
  assert.equal(envelope.report.snapshot.latestObservedTimestamp, null);
  assert.equal(envelope.report.coverage.scope.source, "audit");
  assert.equal(envelope.report.coverage.requestedBlocks, null);
  assert.equal(envelope.report.coverage.traversalComplete, false);
  assert.equal(envelope.report.identity, null);
  assert.deepEqual(generateProofReport({ wallet, scope: data.scope, observations: [...data.observations].reverse(), generatedAt }), envelope);
  const reordered = Object.fromEntries(Object.entries(envelope.report).reverse());
  assert.equal(reportDigest(reordered), envelope.contentHash);
  assert.deepEqual(verifyProofReport(JSON.parse(JSON.stringify(envelope, null, 2)), envelope.contentHash), { ok: true, envelope });
  assert.equal(canonicalReportJson({ z: 1, a: "ü" }), '{"a":"ü","z":1}');
  assert.throws(() => canonicalReportJson({ amount: BigInt(5) }));
  assert.throws(() => canonicalReportJson({ amount: NaN }));
});

test("all reviewed wallets retain settlement references, unclassified rows, and scope caveats", () => {
  let trades = 0;
  let unresolved = 0;
  for (const address of auditedWallets) {
    const evidence = lookupAuditedPerformance(address)!;
    const envelope = generateProofReport({ wallet: address, scope: evidence.scope, observations: evidence.observations, generatedAt });
    assert(verifyProofReport(envelope).ok);
    assert.equal(envelope.report.coverage.providerCompleteness, "unknown");
    assert.equal(envelope.report.autonomousExecution, "unverified");
    assert.equal(envelope.report.performance.realizedPnl, "Insufficient verified history");
    trades += envelope.report.verifiedTrades.length;
    unresolved += envelope.report.unclassified.length;
  }
  assert.equal(trades, 9);
  assert.equal(unresolved, 14);
  const changed = example(mixed);
  assert.equal(changed.report.performance.unclassifiedRatio, 0.5);
  assert.equal(changed.report.unclassified.length, 1);
});

test("detects altered evidence, a replaced digest, and inconsistent rehashed documents", () => {
  const envelope = example();
  const alter = structuredClone(envelope);
  alter.report.observations[0].stockRaw = "1";
  assert.deepEqual(verifyProofReport(alter), { ok: false, reason: "hash-mismatch" });
  const rehash = (data: ProofReport) => ({ ...data, contentHash: reportDigest(data.report) });
  assert.deepEqual(verifyProofReport(rehash(alter), envelope.contentHash), { ok: false, reason: "hash-mismatch" });
  const missing = structuredClone(envelope);
  missing.report.observations[0].settlement = null;
  assert.deepEqual(verifyProofReport(rehash(missing)), { ok: false, reason: "invalid-report" });
  const venueMissing = structuredClone(envelope);
  venueMissing.report.observations[0].venue = null;
  assert.deepEqual(verifyProofReport(rehash(venueMissing)), { ok: false, reason: "invalid-report" });
  const badCount = structuredClone(envelope);
  badCount.report.performance.grossUsdcRaw = "0";
  assert.deepEqual(verifyProofReport(rehash(badCount)), { ok: false, reason: "invalid-report" });
  const duplicate = structuredClone(envelope);
  duplicate.report.observations.push(duplicate.report.observations[0]);
  assert.deepEqual(verifyProofReport(rehash(duplicate)), { ok: false, reason: "invalid-report" });
});

test("preserves live window coverage and rejects claims of complete traversal over gaps", async () => {
  const { client } = replayClient();
  const selected = phase7Trades[0];
  const bounds = { from: String(selected.block - 500), to: String(selected.block) };
  const result = await collectWalletPerformance(client, selected.wallet, bounds, new AbortController().signal);
  assert.equal(result.status, "ready");
  const { observations, scope } = result.report;
  assert.equal(scope.source, "live");
  const complete = generateProofReport({ wallet: selected.wallet, observations, scope, generatedAt });
  assert.equal(complete.report.coverage.fullyTraversedBlocks, "501");
  assert.equal(complete.report.coverage.traversalComplete, true);
  assert(verifyProofReport(complete).ok);
  const partial = generateProofReport({ wallet: selected.wallet, observations, generatedAt,
    scope: { ...scope, windows: scope.windows.slice(0, 1), stop: "upstream" } });
  assert(verifyProofReport(partial).ok);
  assert.equal(partial.report.coverage.traversalComplete, false);
  assert.equal(partial.report.coverage.fullyTraversedBlocks, "500");
  assert.equal(partial.report.performance.tradesPerThousandBlocks, null);
  const bad = structuredClone(partial);
  assert.equal(bad.report.coverage.scope.source, "live");
  bad.report.coverage.scope.stop = null;
  bad.contentHash = reportDigest(bad.report);
  assert.deepEqual(verifyProofReport(bad), { ok: false, reason: "invalid-report" });
});

test("records optional timestamped identity without publishing signing secrets or autonomy claims", () => {
  const { observations, scope } = lookupAuditedPerformance(wallet)!;
  const checked = "2026-10-01T12:00:00.000Z";
  const envelope = generateProofReport({ wallet, observations, scope, generatedAt, identity: {
    ownership: { status: "verified", evidence: { method: "eip191", block: null, verifiedAt: checked } },
    claim: { name: "Test self-description", description: "", agentId: "7", claimedAt: checked },
    registry: { status: "matched", id: "7", block: "5000", owner: wallet, registeredWallet: wallet },
  } });
  assert(verifyProofReport(envelope).ok);
  assert.equal(envelope.report.identity?.claim?.name, "Test self-description");
  assert.equal(envelope.report.autonomousExecution, "unverified");
  const impossible = structuredClone(envelope);
  impossible.report.identity!.ownership = { status: "unverified" };
  impossible.contentHash = reportDigest(impossible.report);
  assert.deepEqual(verifyProofReport(impossible), { ok: false, reason: "invalid-report" });
});

const origin = "http://localhost:3000";
function request(body: object | string, contentType = "application/json", extra: Record<string, string> = {}) {
  return new Request(origin + "/api/v1/proof-reports", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { host: "localhost:3000", "content-type": contentType, ...extra } });
}

test("reviewed trade report forms pin the asset and inclusive bounds and preserve incomplete coverage", async () => {
  const selected = lookupAuditedPerformance(wallet)!.trades.find(trade => trade.asset.symbol === "MSTRc")!;
  const { pathname, query } = auditTradeReportHref(wallet, selected);
  let saved: ProofReport | undefined;
  const handler = createProofReportHandler({ store: {
    async put(envelope) { saved = envelope; return "saved"; },
    async get() { return saved ?? null; },
  } });
  const submit = (data: Record<string, string>) => handler(request(new URLSearchParams(data).toString(),
    "application/x-www-form-urlencoded", { origin }));
  assert.equal(pathname, "/proof-reports");
  assert.deepEqual(query, { wallet, source, asset: selected.asset.address, from: "59089802", to: "59089802" });
  const incomplete = await submit({ ...query, to: "" });
  assert.match(incomplete.headers.get("location")!, /source=audit&asset=&error=invalid$/);
  assert.equal(saved, undefined);
  assert.equal((await handler(request(query))).status, 400);
  const missing = { ...query, from: "59089803", to: "59089808" };
  const empty = await submit(missing);
  const retry = new URL(empty.headers.get("location")!, origin).searchParams;
  assert.deepEqual(Object.fromEntries(retry), { ...missing, error: "audit-missing" });
  assert.equal(saved, undefined);
  const created = await submit(query);
  assert.equal(created.status, 303);
  assert.match(created.headers.get("location")!, /^\/proof-reports\/[a-f0-9]{64}$/);
  const envelope = saved!;
  assert(verifyProofReport(envelope).ok);
  assert.deepEqual(envelope.report.coverage.scope, {
    source, selection: { asset: selected.asset, from: query.from, to: query.to },
  });
  assert.equal(envelope.report.coverage.providerCompleteness, "unknown");
  assert.equal(envelope.report.coverage.traversalComplete, false);
  assert.deepEqual(envelope.report.observations.map(row => row.hash), [selected.hash]);
  assert.equal(envelope.report.identity, null);
  const changed = structuredClone(envelope);
  const scope = changed.report.coverage.scope;
  if (scope.source !== "audit" || !scope.selection) assert.fail("Expected a scoped audit report");
  scope.selection.from = missing.from;
  scope.selection.to = missing.to;
  changed.contentHash = reportDigest(changed.report);
  assert.deepEqual(verifyProofReport(changed), { ok: false, reason: "invalid-report" });
});

test("real audit generation, share redirect, export, capacity, and stored corruption", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentrail-report-"));
  try {
    const store = createProofReportStore(root, 1);
    const handler = createProofReportHandler({ store });
    const response = await handler(request({ wallet, source }));
    assert.equal(response.status, 201);
    const { envelope, links } = await response.json();
    assert(verifyProofReport(envelope, envelope.contentHash).ok);
    assert.equal(response.headers.get("location"), links.page);
    assert.equal(links.json, "/api/v1/proof-reports/" + envelope.contentHash);
    assert.equal((await store.put(envelope)), "saved");
    assert.equal((await readdir(root)).length, 1);
    const exported = await exportProofReport(envelope.contentHash, store);
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get("content-disposition")!, /attachment/);
    assert.deepEqual(await exported.json(), envelope);
    assert.equal((await exportProofReport("../", store)).status, 400);
    assert.equal((await exportProofReport("0".repeat(64), store)).status, 404);
    assert.equal((await handler(request({ wallet: mixed, source }))).status, 507);
    const directory = await mkdtemp(join(tmpdir(), "agentrail-form-report-"));
    try {
      const formHandler = createProofReportHandler({ store: createProofReportStore(directory) });
      const form = new URLSearchParams({ wallet, source }).toString();
      assert.equal((await formHandler(request(form, "application/x-www-form-urlencoded", { origin: "https://wrong.example" }))).headers.get("location"), "/proof-reports?error=origin");
      const redirected = await formHandler(request(form, "application/x-www-form-urlencoded", { origin }));
      assert.equal(redirected.status, 303);
      assert.match(redirected.headers.get("location")!, /^\/proof-reports\/[a-f0-9]{64}$/);
    } finally { await rm(directory, { recursive: true, force: true }); }
    await writeFile(join(root, envelope.contentHash + ".json"), JSON.stringify(example(mixed)));
    assert.equal((await exportProofReport(envelope.contentHash, store)).status, 503);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("rejects malformed input before work and bounds concurrent generation and request rate", async () => {
  let entered = 0;
  let release!: () => void;
  let started!: () => void;
  const both = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const handler = createProofReportHandler({
    store: { async put() { return "saved"; }, async get() { return null; } },
    now: () => 1,
    async generate() { if (++entered === 2) started(); await gate; return { status: "ready", envelope: example() }; },
  });
  for (const input of [{ wallet: "0x0", source }, { wallet, source: "demo" },
    { wallet, source, from: "1", to: "5" }, { wallet, source: "live", from: "1", to: "3000" },
    { wallet, source, agentId: "abc" }, { wallet, source, includeIdentity: "true" }]) {
    assert.equal((await handler(request(input))).status, 400);
  }
  assert.equal((await handler(request("x".repeat(2049)))).status, 400);
  assert.equal((await handler(request({ wallet, source }, "text/plain"))).status, 415);
  assert.equal((await handler(request({ wallet, source }, "application/json", { origin: "https://wrong.example" }))).status, 403);
  assert.equal(entered, 0);
  const pending = [handler(request({ wallet, source })), handler(request({ wallet: mixed, source }))];
  await both;
  try { assert.equal((await handler(request({ wallet, source }))).status, 429); }
  finally { release(); }
  assert((await Promise.all(pending)).every(response => response.status === 201));
  for (let n = 2; n < 20; n++) assert.equal((await handler(request({ wallet, source }))).status, 201);
  assert.equal((await handler(request({ wallet, source }))).status, 429);
  assert.equal(entered, 20);
});
