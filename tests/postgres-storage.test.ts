import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createWalletOwnershipHandler } from "../lib/identity/wallet-ownership";
import { lookupAuditedPerformance } from "../lib/performance/audit";
import { proofSampleWallet } from "../lib/proof-reports/contract";
import { createGenerationRecords } from "../lib/proof-reports/generation-records";
import { canonicalReportJson, generateProofReport } from "../lib/proof-reports/report";
import { createSharedProofReportStore } from "../lib/proof-reports/store";
import { createDailyReportBudget, reportGenerationOpen } from "../lib/storage/report-admission";
import { createPostgresStore, postgresPool } from "../lib/storage/postgres";
import { createRefreshJobs, walletPrefix } from "../lib/wallet-refresh/jobs";
import { emptyTotals, type Checkpoint, type PublicJob, type WorkerResult } from "../lib/wallet-refresh/model";
import { createRefreshRoute } from "../lib/wallet-refresh/route";
import { localRefreshSettlement } from "../lib/wallet-refresh/settlement";
import { checkWalletReportDatabase } from "../scripts/check-wallet-report-staging";

const adminUrl = process.env.AGENTRAIL_TEST_POSTGRES_URL;
const namespace = "phase25-test";
const migration = new URL("../supabase/migrations/20261121205902_agentrail_postgres.sql", import.meta.url);

function replay<T>(script: string, args: string[], input?: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = execFile("python3", ["-B", script, ...args],
      { maxBuffer: 4_000_000, timeout: 30_000, env: { NODE_ENV: "test", PATH: process.env.PATH, LANG: "C.UTF-8" } },
      (error, stdout) => {
        if (error) return reject(new Error(`Offline worker failed (${error.code}).`));
        try { resolve(JSON.parse(stdout) as T); } catch (error) { reject(error); }
      });
    child.stdin?.on("error", reject);
    child.stdin?.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

test("PostgreSQL migration, independent connections, expiration and report controls", {
  skip: adminUrl ? false : "Provide a fresh loopback database with AGENTRAIL_TEST_POSTGRES_URL",
}, async t => {
  const url = new URL(adminUrl!);
  assert.equal(url.protocol, "postgresql:");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/agentrail_test");
  assert.equal(url.search + url.hash, "");
  const admin = postgresPool(url.href, false);
  t.after(() => admin.end({ timeout: 1 }));
  await admin.unsafe(await readFile(migration, "utf8")).simple();
  await admin.unsafe(await readFile(new URL("../supabase/migrations/20261129085121_wallet_refresh_queue.sql", import.meta.url), "utf8")).simple();
  await admin.unsafe(await readFile(new URL("../supabase/migrations/20261129091206_wallet_refresh_refunds.sql", import.meta.url), "utf8")).simple();
  await admin`alter role agentrail_runtime login`;
  url.username = "agentrail_runtime";
  const poolA = postgresPool(url.href, false);
  const poolB = postgresPool(url.href, false);
  t.after(async () => { await Promise.all([poolA.end({ timeout: 1 }), poolB.end({ timeout: 1 })]); });
  const a = createPostgresStore(poolA, namespace);
  const b = createPostgresStore(poolB, namespace);

  await t.test("staging probe accepts the restricted runtime role and detects direct table access", async () => {
    await checkWalletReportDatabase(poolA);
    await assert.rejects(checkWalletReportDatabase(admin), /restricted runtime grants/);
    await admin`grant select on agentrail.records to agentrail_runtime`;
    try {
      await assert.rejects(checkWalletReportDatabase(poolB), /restricted runtime grants/);
    } finally {
      await admin`revoke select on agentrail.records from agentrail_runtime`;
    }
  });

  await t.test("runtime cannot directly modify tables or the pause switch", async () => {
    await assert.rejects(poolA`select * from agentrail.reports`, { code: "42501" });
    await assert.rejects(poolB`insert into agentrail.report_policy (namespace) values ('other')`, { code: "42501" });
    await assert.rejects(a.swap("hosted-reports:control", null, "open"), /Shared storage unavailable/);
    assert.equal(await reportGenerationOpen(b), false);
  });

  await t.test("CAS is atomic for absent keys and checks expiry after waiting on a lock", async () => {
    assert.equal((await a.read("fixture")).value, null);
    const winner = await Promise.all([a.swap("fixture", null, "a"), b.swap("fixture", null, "b")]);
    assert.deepEqual(winner.sort(), [false, true]);
    assert.match((await a.read("fixture")).value!, /^[ab]$/);
    assert(await a.swap("expiry", null, "value", 30));
    await delay(45);
    assert.equal((await b.read("expiry")).value, null);
    assert(await b.swap("expiry", null, "fresh"));
    let lateSwap!: Promise<boolean>;
    await admin.begin(async tx => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${namespace + ":deadline"}, 0))`;
      const before = (await a.read("deadline")).time + 60;
      lateSwap = b.swap("deadline", null, "late", 600, before);
      await delay(120);
    });
    assert.equal(await lateSwap, false);
    assert.equal((await a.read("deadline")).value, null);
    assert(await a.swap("expiry", "fresh", null));
    assert.equal((await b.read("expiry")).value, null);
  });

  await t.test("wallet refresh queue is private and serialized across Postgres connections", async () => {
    const wallet = "0x" + "12".repeat(20);
    const base = { block: 100, hash: "0x" + "ab".repeat(32) };
    const jobsA = createRefreshJobs(a), jobsB = createRefreshJobs(b);
    await admin`create role agentrail_refresh_test_visitor`;
    assert.equal((await admin`select has_function_privilege('agentrail_refresh_test_visitor',
      'agentrail.due_wallet_refresh(text, integer)', 'EXECUTE') as allowed`)[0].allowed, false);
    assert.equal((await admin`select has_function_privilege('agentrail_refresh_test_visitor',
      'agentrail.wallet_refresh_refund_wallets(text, integer)', 'EXECUTE') as allowed`)[0].allowed, false);
    await assert.rejects(poolB`select * from agentrail.records`, { code: "42501" });
    const checkpoint = { wallet, header: base, bindings: { "1": wallet },
      inventory: {}, versions: { catalog_sha256: "fixture", classifier_sha256: "fixture" } };
    assert.equal(await jobsA.seed(checkpoint), true);
    const requests = await Promise.all([jobsA.request(wallet, "requester-a", "repeat-key"), jobsB.request(wallet, "requester-b", "repeat-key")]);
    assert.deepEqual(requests.map(job => job.code).sort(), ["busy", "ok"]);
    const winner = requests.find(job => job.code === "ok");
    assert(winner);
    const subject = requests[0] === winner ? "requester-a" : "requester-b";
    assert.deepEqual(await jobsB.due(), [wallet]);
    const claims = await Promise.all([jobsA.claim(wallet), jobsB.claim(wallet)]);
    assert.equal(claims.filter(Boolean).length, 1);
    assert.deepEqual(await jobsA.due(), []);
    assert.equal((await jobsB.public(wallet))?.result?.through, base.block);
    const target = { block: 220, hash: "0x" + "ac".repeat(32) };
    assert.equal(await jobsB.finish(wallet, claims.find(Boolean)!, target), true);
    assert.equal(await jobsA.reservePayment(wallet, winner.job.id, subject), true);
    assert.equal(await jobsA.authorize(wallet, winner.job.id, subject, "mock-payer", "mock-transaction"), true);
    const run = await jobsB.claim(wallet);
    assert(run);
    assert.equal(await jobsB.finish(wallet, run, { kind: "complete", checkpoint: { ...checkpoint, header: target },
      totals: emptyTotals }), true);
    assert.equal((await jobsA.public(wallet))?.result?.through, target.block);
    assert.equal((await jobsA.privateJob(wallet, winner.job.id, subject))?.phase, "complete");

    const next = await jobsA.request(wallet, subject, "failing-paid-job");
    assert.equal(next.code, "ok");
    const pin = await jobsB.claim(wallet);
    assert(pin);
    await jobsA.finish(wallet, pin, { block: 230, hash: "0x" + "ad".repeat(32) });
    const tx = `0x${"11".repeat(32)}` as const;
    const payer = `0x${"23".repeat(20)}` as const;
    const intent = { mode: "mock" as const, reference: "private-proof", payer, recipient: payer,
      amount: "100000", nonce: tx, validAfter: "1", validBefore: "2" };
    assert.equal(await jobsB.reservePayment(wallet, next.job.id, subject, intent), true);
    assert.equal(await jobsA.authorize(wallet, next.job.id, subject, payer, tx, intent.reference), true);
    const attempt = await jobsB.claim(wallet);
    assert(attempt);
    assert.equal(await jobsA.finish(wallet, attempt, { kind: "failed", through: 225, reason: "budget" }), true);
    assert.deepEqual(await jobsB.refundWallets(), [wallet]);
    assert.equal((await jobsB.public(wallet))?.result?.through, target.block);
    const refund = `0x${"12".repeat(32)}` as const;
    assert.equal(await jobsA.setRefund(wallet, next.job.id, refund, false), true);
    assert.equal(await jobsB.setRefund(wallet, next.job.id, refund, true), true);
    assert.deepEqual(await jobsA.refundWallets(), []);
  });

  await t.test("paid report survives worker lease loss and web runtime replacement on PostgreSQL", {
    skip: !existsSync(".agentrail/data/wallet-refresh-phase4d/SHA256SUMS") && "Requires the local audit fixture.",
  }, async t => {
    const origin = "https://agentrail-report.test";
    const wallet = "0x3e1fe6c4e81b9f59912b0b9074e71dd2f1a61919";
    const payer = `0x${"44".repeat(20)}` as const;
    const ns = "staging-phase4f-test";
    const folder = await mkdtemp(join(tmpdir(), "agentrail-phase4f-replay-"));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const make = (connection: ReturnType<typeof postgresPool>) => {
      const storage = createPostgresStore(connection, ns);
      const jobs = createRefreshJobs(storage);
      const checkout = localRefreshSettlement(storage, jobs, origin, "100000");
      const route = createRefreshRoute({ jobs, origin, checkout, report: { amount: "100000", fixtureWallet: wallet } });
      return { jobs, route };
    };
    const app = make(poolA);
    const worker = make(poolB);
    const cohort = await replay<Checkpoint[]>("scripts/wallet-refresh-worker.py", ["seed"]);
    assert.equal(cohort.length, 87);
    for (const state of cohort) assert(await app.jobs.seed(state));
    const checkpoints = () => admin`select key, value::jsonb -> 'checkpoint' as checkpoint from agentrail.records
      where namespace = ${ns} and key like ${walletPrefix + "%"} order by key`;
    const before = await checkpoints();
    const storageUsage = async () => (await admin`select count(*)::int as rows, sum(octet_length(value))::int as logical_bytes,
      sum(pg_column_size(value))::int as stored_value_bytes from agentrail.records where namespace = ${ns}`)[0];
    const baselineUsage = await storageUsage();
    const endpoint = origin + "/api/v1/wallet-report";
    const post = (body: object, cookie = "") => new Request(endpoint, { method: "POST", headers: {
      host: new URL(origin).host, origin, cookie, "content-type": "application/json",
      "idempotency-key": "phase4f-postgres-replay",
    }, body: JSON.stringify(body) });
    const get = (query = "", cookie = "") => new Request(endpoint + "?wallet=" + wallet + query,
      { headers: { host: new URL(origin).host, cookie } });
    const request = { action: "request", wallet };
    const session = await app.route.POST(post(request));
    assert.equal(session.status, 428);
    assert.match(session.headers.get("set-cookie")!, /^__Host-agentrail-refresh-requester=.*; HttpOnly; SameSite=Strict; Path=\/; .*; Secure$/);
    const cookie = session.headers.get("set-cookie")!.split(";")[0];
    const create = await app.route.POST(post(request, cookie));
    assert.equal(create.status, 202);
    const { id } = await create.json() as PublicJob;
    const stages: Record<string, unknown>[] = [];
    const run = async (claim: Awaited<ReturnType<typeof worker.jobs.claim>>) => {
      assert(claim);
      const result = await replay<WorkerResult & { metrics: unknown; workerWallMs: number; workerCpuMs: number;
        workerMaxRssKiB: number }>("scripts/wallet-report-worker.py", [folder, "historical-fixture"], claim);
      stages.push({ action: claim.action, result: result.kind, metrics: result.metrics,
        workerWallMs: result.workerWallMs, workerCpuMs: result.workerCpuMs, workerMaxRssKiB: result.workerMaxRssKiB });
      return result;
    };
    const pin = await worker.jobs.claim(wallet);
    assert(pin && await worker.jobs.finish(wallet, pin, await run(pin)));
    const checkout = { action: "checkout", wallet, job: id, mockPayer: payer };
    const challenge = await app.route.POST(post({ action: "checkout", wallet, job: id }, cookie));
    assert.equal(challenge.status, 402);
    assert(challenge.headers.has("payment-required"));
    const paid = await app.route.POST(post(checkout, cookie));
    assert.equal(paid.status, 202);
    assert(paid.headers.has("payment-response"));
    const duplicate = await worker.route.POST(post(checkout, cookie));
    assert.equal(duplicate.status, 202);
    assert.equal(duplicate.headers.has("payment-response"), false);
    assert.equal((await worker.route.GET(get("&job=" + id))).status, 404);

    const first = await worker.jobs.claim(wallet);
    assert(first && await worker.jobs.finish(wallet, first, await run(first)));
    const partial = await (await app.route.GET(get())).json();
    assert.equal(partial.report.status, "in_progress");
    assert.equal(partial.report.report.coverage.candidates_processed, 30);
    assert.equal(partial.report.report.buys, 1);
    const interrupted = await worker.jobs.claim(wallet);
    const stale = await run(interrupted);
    assert(interrupted && stale.kind === "report-stage");
    // Simulate expiry without waiting 100 seconds. This owner write is confined
    // to the test namespace, after the restarted worker has saved the evidence.
    const row = await admin`update agentrail.records set value =
      jsonb_set(jsonb_set(value::jsonb, '{wakeAt}', '0'), '{active,lease,until}', '0')::text
      where namespace = ${ns} and key = ${walletPrefix + wallet} returning key`;
    assert.equal(row.length, 1);
    const replacementPool = postgresPool(url.href, false);
    t.after(() => replacementPool.end({ timeout: 1 }));
    const replacement = make(replacementPool);
    assert.deepEqual(await replacement.jobs.due(), [wallet]);
    const resumed = await replacement.jobs.claim(wallet);
    assert.equal(resumed?.job.id, id);
    assert.equal(await worker.jobs.finish(wallet, interrupted, stale), false);
    assert(resumed && await replacement.jobs.finish(wallet, resumed, await run(resumed)));
    const response = await replacement.route.GET(get());
    assert.equal(response.status, 200);
    const body = await response.text();
    const published = JSON.parse(body).report;
    assert.equal(published.status, "fulfilled");
    assert.equal(published.report.volume_usdc_raw, "50246195");
    assert.equal(published.report.coverage.canonical_receipts, 55);
    for (const field of [id, payer, resumed.job.reportTerms!.recipient]) assert(!body.includes(field));
    assert.equal((await (await replacement.route.GET(get("&job=latest", cookie))).json()).phase, "complete");
    assert.deepEqual(await checkpoints(), before);
    const scratchBytes = (await stat(join(folder, id, "report.sqlite"))).size;
    t.diagnostic(JSON.stringify({ rehearsal: "loopback-postgres-with-historical-replay", checkpoints: before.length,
      baselineUsage, completedUsage: await storageUsage(), reportBytes: Buffer.byteLength(body), scratchBytes, stages }));
  });

  const now = Date.now();
  const report = (offset: number) => generateProofReport({
    ...lookupAuditedPerformance(proofSampleWallet)!, generatedAt: new Date(now + offset).toISOString(),
  });
  const first = report(0);
  const second = report(1);
  const third = report(2);
  const size = Buffer.byteLength(canonicalReportJson(first));
  await t.test("shared report writes serialize pause, digest, count and bytes and roll back on error", async () => {
    const store = (backend: typeof a, maxCount: number, maxBytes: number) =>
      createSharedProofReportStore(backend, { backend, limits: { maxCount, maxBytes } });
    assert.equal(await store(a, 2, size * 3).put(first), "paused");
    await admin`insert into agentrail.report_policy (namespace, generation_open) values (${namespace}, true)`;
    assert.equal(await reportGenerationOpen(b), true);
    assert.equal(await store(a, 2, size - 1).put(first), "full");
    assert.deepEqual(await Promise.all([store(a, 2, size * 3).put(first), store(b, 2, size * 3).put(first)]), ["saved", "saved"]);
    assert.deepEqual(await store(b, 2, size * 3).get(first.contentHash), first);
    assert.equal(await store(b, 2, size * 2 - 1).put(second), "full");
    await assert.rejects(b.putBoundedReport("0".repeat(64), "x".repeat(131073), { maxCount: 2, maxBytes: 262144 }));
    const writes = await Promise.all([store(a, 2, size * 3).put(second), store(b, 2, size * 3).put(third)]);
    assert.deepEqual(writes.sort(), ["full", "saved"]);
    const [policy] = await admin`select report_count, envelope_bytes::int from agentrail.report_policy where namespace = ${namespace}`;
    assert.deepEqual(policy, { report_count: 2, envelope_bytes: size * 2 });

    let pendingWrite!: Promise<"saved" | "full" | "paused">;
    await admin.begin(async tx => {
      await tx`update agentrail.report_policy set generation_open = false where namespace = ${namespace}`;
      pendingWrite = store(a, 3, size * 4).put(report(3));
      await delay(30);
    });
    assert.equal(await pendingWrite, "paused");
    assert.equal(await reportGenerationOpen(a), false);
    assert.deepEqual(await store(b, 2, size * 3).get(first.contentHash), first);
  });

  await t.test("generation idempotency, daily budget and challenge redemption are shared", async () => {
    const recordsA = createGenerationRecords(a);
    const recordsB = createGenerationRecords(b);
    const claims = await Promise.all([recordsA.acquire("fingerprint", "key-fixture"), recordsB.acquire("fingerprint", "key-fixture")]);
    assert.deepEqual(claims.map(claim => claim.status).sort(), ["pending", "started"]);
    const winner = claims.find(claim => claim.status === "started");
    assert(winner);
    assert.equal(await winner.finish(first.contentHash), true);
    assert.deepEqual(await recordsB.lookup("key-fixture", "fingerprint"), { status: "replay", hash: first.contentHash });
    assert.equal((await recordsA.lookup("key-fixture", "other")).status, "conflict");
    const reserved = await Promise.all([createDailyReportBudget(a, 1)(), createDailyReportBudget(b, 1)()]);
    assert.equal(reserved.filter(value => value === null).length, 1);
    assert.equal(typeof reserved.find(value => value !== null), "number");

    const origin = "https://agentrail.test";
    const request = (payload: object) => new Request(origin + "/api/v1/wallet-ownership", {
      method: "POST", headers: { host: "agentrail.test", origin, "content-type": "application/json" }, body: JSON.stringify(payload),
    });
    let checks = 0;
    const options = {
      configuredOrigin: origin,
      store: { async read() { return null; }, async write() { throw new Error("Unexpected write"); } },
      async verify() { checks++; return null; },
    };
    const issue = createWalletOwnershipHandler({ ...options, backend: a });
    const redeem = createWalletOwnershipHandler({ ...options, backend: b });
    const issued = await issue(request({ action: "challenge", chainId: 8453, wallet: proofSampleWallet }));
    assert.equal(issued.status, 200);
    const { token } = await issued.json();
    const signed = { action: "verify", token, signature: "0x01" };
    await Promise.all([issue(request(signed)), redeem(request(signed))]);
    assert.equal(checks, 1);
  });
});
