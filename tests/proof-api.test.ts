import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lookupAuditedPerformance } from "../lib/performance/audit";
import { maxVerificationBytes, proofApiLimits, proofReportGenerate, proofReportVerify, proofSampleWallet } from "../lib/proof-reports/contract";
import { createProofExportHandler, createProofReadAdmission, createProofReportHandler, createProofVerificationHandler } from "../lib/proof-reports/http";
import { generateProofReport, reportDigest } from "../lib/proof-reports/report";
import { createProofReportStore } from "../lib/proof-reports/store";
import { createMemoryStore } from "../lib/storage/atomic";

const envelope = generateProofReport({
  ...lookupAuditedPerformance(proofSampleWallet)!, generatedAt: "2026-11-19T00:00:00.000Z",
});
const hash = envelope.contentHash;
const store = { async get() { return envelope; }, async put() { return "saved" as const; } };
const audit = { wallet: proofSampleWallet, source: "audit" };
const live = { wallet: proofSampleWallet, source: "live", from: "59089802", to: "59089802" };

function post(path: string, value: unknown, extraHeaders: Record<string, string> = {}) {
  return new Request("http://localhost:3000" + path, {
    method: "POST", body: typeof value === "string" ? value : JSON.stringify(value),
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

test("agent generation admits only valid bounded requests and preserves safe result statuses", async () => {
  const accepted: unknown[] = [];
  const handler = createProofReportHandler({
    store, explicit: true,
    async generate(input) {
      accepted.push(input);
      return { status: "ready", envelope };
    },
  });
  for (const value of [
    { ...audit, from: "" }, { ...audit, agentId: "" }, { ...audit, includeIdentity: "true" },
    { ...audit, wallet: "0x" + "0".repeat(40) }, { ...audit, chainId: 1 }, { ...audit, agentId: "9".repeat(78) },
    { ...live, from: "01" }, { ...live, from: "59089803" }, { ...live, to: "59091802" },
    { ...live, to: undefined }, { ...live, from: 59089802 }, [audit], "{",
  ]) assert.equal((await handler(post(proofReportGenerate, value))).status, 400);
  const missing = await handler(post(proofReportGenerate, { ...live, from: undefined, to: undefined }));
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error.code, "bounds-required");
  assert.equal((await handler(post(proofReportGenerate, audit, { "content-type": "text/plain" }))).status, 415);
  assert.equal((await handler(post(proofReportGenerate, audit, { origin: "https://other.example" }))).status, 403);
  assert.equal((await handler(post(proofReportGenerate, " ".repeat(proofApiLimits.generationBytes + 1)))).status, 413);
  assert.equal(accepted.length, 0);
  const response = await handler(post(proofReportGenerate, { ...live, to: "59091801", agentId: "007" }));
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("location"), (await response.json()).links.json);
  assert.deepEqual(accepted[0], { wallet: live.wallet, source: "live", bounds: { from: live.from, to: "59091801" },
    agentId: "7", includeIdentity: false });

  for (const [status, httpStatus] of [["invalid-range", 422], ["scan-unavailable", 503], ["audit-missing", 404]] as const) {
    const generate = createProofReportHandler({ store, explicit: true, async generate() { return { status }; } });
    const result = await generate(post(proofReportGenerate, live));
    assert.equal(result.status, httpStatus);
    assert.equal((await result.json()).error.code, status);
  }
});

test("verification validates the wrapper, rejects tampered and rehashed inconsistent evidence, and rate limits retries", async () => {
  let time = 0;
  const verify = createProofVerificationHandler(() => time);
  const body = { expectedHash: hash, envelope };
  assert.equal((await verify(post(proofReportVerify, { envelope }))).status, 400);
  assert.equal((await verify(post(proofReportVerify, { ...body, expectedHash: 7 }))).status, 400);
  assert.equal((await verify(post(proofReportVerify, { ...body, extra: true }))).status, 400);
  assert.equal((await verify(post(proofReportVerify, body, { "content-type": "text/plain" }))).status, 415);
  assert.equal((await verify(post(proofReportVerify, body, { origin: "https://other.example" }))).status, 403);
  assert.equal((await verify(post(proofReportVerify, " ".repeat(maxVerificationBytes + 1)))).status, 413);
  const wrong = await verify(post(proofReportVerify, { ...body, expectedHash: "0".repeat(64) }));
  assert.equal(wrong.status, 422);
  assert.equal((await wrong.json()).error.code, "hash-mismatch");

  const altered = structuredClone(envelope);
  altered.report.verifiedTrades.pop();
  altered.contentHash = reportDigest(altered.report);
  const rehashed = await verify(post(proofReportVerify, { envelope: altered, expectedHash: altered.contentHash }));
  assert.equal(rehashed.status, 422);
  assert.equal((await rehashed.json()).error.code, "invalid-report");
  for (let index = 6; index < proofApiLimits.verification.requestsPerMinute; index++) {
    const validated = await verify(post(proofReportVerify, body));
    assert.equal(validated.status, 200);
    assert.equal(validated.headers.get("cache-control"), "no-store");
  }
  const overloaded = await verify(post(proofReportVerify, body));
  assert.equal(overloaded.status, 429);
  assert.equal(overloaded.headers.get("retry-after"), "60");
  time += 60_000;
  assert.equal((await verify(post(proofReportVerify, body))).status, 200);
});

test("verification bounds parallel request body readers", async () => {
  const verify = createProofVerificationHandler();
  const complete: (() => void)[] = [];
  const pending = Array.from({ length: proofApiLimits.verification.concurrency }, () => verify(
    new Request("http://localhost:3000" + proofReportVerify, {
      method: "POST", headers: { "content-type": "application/json" }, duplex: "half",
      body: new ReadableStream<Uint8Array>({ start(controller) {
        complete.push(() => controller.close());
      } }),
    } as RequestInit & { duplex: "half" }),
  ));
  try {
    assert.equal((await verify(post(proofReportVerify, { expectedHash: hash, envelope }))).status, 429);
  } finally {
    complete.forEach(close => close());
    assert((await Promise.all(pending)).every(response => response.status === 400));
  }
});

test("retrieval bounds concurrency and protects immutable hash files from symlinks and replace races", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agentrail-store-race-"));
  try {
    const first = createProofReportStore(directory);
    const second = createProofReportStore(directory);
    assert.deepEqual(await Promise.all([first.put(envelope), second.put(envelope)]), ["saved", "saved"]);
    assert.deepEqual(await first.get(hash), envelope);
    const file = join(directory, hash + ".json");
    await rm(file);
    const alternate = join(directory, "alternate.json");
    await writeFile(alternate, JSON.stringify(envelope));
    await symlink(alternate, file);
    const read = createProofExportHandler(first);
    const result = await read(hash);
    assert.equal(result.status, 503);
    assert.equal((await result.json()).error.code, "unavailable");

    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const delayed = createProofExportHandler({ ...store, async get() { await waiting; return envelope; } });
    const pending = Array.from({ length: proofApiLimits.retrieval.concurrency }, () => delayed(hash));
    try {
      assert.equal((await delayed(hash)).status, 429);
    } finally {
      release();
      assert((await Promise.all(pending)).every(response => response.status === 200));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("public report pages and the JSON export share the same retrieval capacity", async () => {
  const backend = createMemoryStore();
  const readPage = createProofReadAdmission(backend);
  const exportReport = createProofExportHandler(store, undefined, backend);
  const slots = await Promise.all(Array.from({ length: proofApiLimits.retrieval.concurrency }, () => readPage()));
  try {
    assert(slots.every(slot => slot.release));
    assert.equal((await exportReport(hash)).status, 429);
  } finally {
    for (const slot of slots) await slot.release?.();
  }
  assert.equal((await exportReport(hash)).status, 200);
});
