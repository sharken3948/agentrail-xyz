import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { test } from "node:test";
import { createSharedProfileStore } from "../lib/identity/profile-store";
import { createWalletOwnershipHandler } from "../lib/identity/wallet-ownership";
import { lookupAuditedPerformance } from "../lib/performance/audit";
import { proofReportGenerate, proofSampleWallet } from "../lib/proof-reports/contract";
import { createGenerationRecords, generationLeaseMs } from "../lib/proof-reports/generation-records";
import { createProofReportHandler, createProofExportHandler } from "../lib/proof-reports/http";
import { generateProofReport } from "../lib/proof-reports/report";
import { createSharedProofReportStore } from "../lib/proof-reports/store";
import { createAdmission } from "../lib/storage/admission";
import { createMemoryStore, type AtomicStore } from "../lib/storage/atomic";
import { observe } from "../lib/storage/metrics";
import { createRedisStore } from "../lib/storage/redis";
import { pilotBackend } from "../lib/storage/runtime";

const origin = "https://agentrail.test";
const time = Date.parse("2026-11-20T10:00:00.000Z");
const audit = { wallet: proofSampleWallet, source: "audit" };
const sample = generateProofReport({ ...lookupAuditedPerformance(proofSampleWallet)!, generatedAt: new Date(time).toISOString() });
const key = "example-random-key-82d9c2";
const challengeInput = { action: "challenge", chainId: 8453, wallet: proofSampleWallet };

function post(body: object, key?: string) {
  return new Request(origin + proofReportGenerate, { method: "POST",
    body: JSON.stringify(body), headers: { "content-type": "application/json", host: "agentrail.test", origin,
      ...(key ? { "Idempotency-Key": key } : {}) } });
}

// The fixture models the REST command contract against one atomic clock and one storage authority.
function fakeRedis(now = () => time) {
  const storage = createMemoryStore(now);
  let available = true;
  const transport: typeof fetch = async (url, init) => {
    assert.equal(String(url), "https://storage.invalid/");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.cache, "no-store");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture");
    const [op, script, keys, key, missing, expected, operation, encoded, before, ttl] = JSON.parse(String(init?.body));
    assert.equal(op, "EVAL");
    assert.equal(keys, "1");
    assert.match(key, /^agentrail:multi-worker:v1:/);
    if (!available) return Response.json({ error: "fixture-private-outage" }, { status: 503 });
    assert.match(script, /redis\.call\('TIME'\)/);
    if (missing === undefined) {
      const { time, value } = await storage.read(key);
      return Response.json({ result: [time, value] });
    }
    const stored = await storage.swap(key, missing === "missing" ? null : expected, operation === "delete" ? null : encoded,
      Number(ttl) || undefined, Number(before) || undefined);
    return Response.json({ result: Number(stored) });
  };
  return { storage, transport, setAvailable: (value: boolean) => { available = value; }, client: () => createRedisStore("https://storage.invalid", "fixture", "multi-worker", transport) };
}

test("independent Node workers share single-use challenges, durable claims and report retries", { timeout: 120_000 }, async t => {
  const server = fakeRedis();
  const workers: ChildProcess[] = [];
  t.after(async () => {
    await Promise.all(workers.map(async worker => {
      if (worker.exitCode === null && worker.signalCode === null) {
        const exited = once(worker, "exit");
        worker.kill();
        await exited;
      }
    }));
  });
  let checks = 0;
  let number = 0;
  type Message =
    | { type: "ready" | "verified" }
    | { type: "storage"; id: number; command: readonly string[] }
    | { type: "response"; id: number; status: number; headers: Record<string, string>; body: Record<string, unknown> };
  type Reply = Extract<Message, { type: "response" }>;
  function begin() {
    const worker = fork(join(process.cwd(), "tests/fixtures/shared-pilot-worker.ts"), [],
      { execArgv: ["--conditions=react-server", "--import", "tsx"] });
    workers.push(worker);
    const ready = new Promise<void>((resolve, reject) => {
      worker.on("message", (message: Message) => {
        if (message.type === "ready") resolve();
        if (message.type === "verified") checks++;
        if (message.type === "storage") {
          void server.transport("https://storage.invalid/", {
            cache: "no-store", redirect: "error", headers: { Authorization: "Bearer fixture" }, body: JSON.stringify(message.command),
          }).then(async response => worker.send({ type: "storage", id: message.id, body: await response.json(), status: response.status }))
            .catch(() => worker.kill());
        }
      });
      worker.once("error", reject);
      worker.once("exit", code => reject(new Error(`Worker exited before startup (${code}).`)));
    });
    return async (endpoint: "wallet" | "proof", body: object, key?: string) => {
      await ready;
      const id = ++number;
      return new Promise<Reply>((resolve, reject) => {
        const onMessage = (message: Message) => {
          if (message.type !== "response" || message.id !== id) return;
          worker.off("message", onMessage);
          worker.off("exit", onExit);
          resolve(message);
        };
        const onExit = (code: number | null) => reject(new Error(`Worker exited during request (${code}).`));
        worker.on("message", onMessage);
        worker.once("exit", onExit);
        worker.send({ type: "request", id, endpoint, body, key });
      });
    };
  }
  const a = begin();
  const b = begin();
  const issued = await a("wallet", { ...challengeInput, claim: { name: "Shared profile", description: "", agentId: null } });
  assert.equal(issued.status, 200);
  const body = { action: "verify", token: issued.body.token, signature: "0x11" };
  const retired = await b("wallet", body);
  assert.equal(retired.status, 200);
  const replayed = await a("wallet", body);
  assert.equal(replayed.status, 409);
  assert.equal(checks, 1);
  const profile = await createSharedProfileStore(server.client()).read(origin, proofSampleWallet);
  assert.equal(profile?.claim?.name, "Shared profile");

  const generated = await a("proof", audit, key);
  assert.equal(generated.status, 201);
  const replay = await b("proof", audit, key);
  assert.equal(replay.status, 201);
  assert.equal(replay.headers["idempotency-replayed"], "true");
  assert.deepEqual(replay.body, generated.body);
});

test("deduplicates concurrent generations and fences expired owners", async () => {
  let clock = time;
  const server = fakeRedis(() => clock);
  const store = createSharedProofReportStore(server.client());
  let calls = 0;
  let unblock!: () => void;
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  const a = createProofReportHandler({ store, backend: server.client(), explicit: true, async generate() {
    calls++;
    started();
    await gate;
    return { status: "ready", envelope: sample };
  } });
  const b = createProofReportHandler({ store, backend: server.client(), explicit: true, async generate() {
    calls++;
    return { status: "ready", envelope: sample };
  } });
  const init = a(post(audit, key));
  await running;
  try {
    for (const second of [key, "different-key-52a42", undefined]) {
      const blocked = await b(post(audit, second));
      assert.equal(blocked.status, 409);
      assert.equal(blocked.headers.get("retry-after"), "5");
      assert.equal((await blocked.json()).error.code, "generation-pending");
    }
    const conflict = await b(post({ ...audit, agentId: "7" }, key));
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error.code, "idempotency-conflict");
  } finally { unblock(); }
  assert.equal((await init).status, 201);
  assert.equal((await b(post({ ...audit, wallet: audit.wallet.toLowerCase() }, key))).headers.get("idempotency-replayed"), "true");
  assert.equal(calls, 1);
  assert.equal((await createProofExportHandler(createSharedProofReportStore(server.client()))(sample.contentHash)).status, 200);
  clock += 24 * 60 * 60_000;
  assert.equal((await b(post(audit, key))).headers.get("idempotency-replayed"), null);
  assert.equal(calls, 2);

  const first = await createGenerationRecords(server.client()).acquire("fixture-query", "fencing-key");
  assert.equal(first.status, "started");
  clock += generationLeaseMs;
  const next = await createGenerationRecords(server.client()).acquire("fixture-query", "fencing-key");
  assert.equal(next.status, "started");
  assert.equal(await first.active(), false);
  assert.equal(await first.finish("a".repeat(64)), false);
  assert.equal(await next.finish(sample.contentHash), true);
  assert.deepEqual(await createGenerationRecords(server.client()).lookup("fencing-key", "fixture-query"),
    { status: "replay", hash: sample.contentHash });
});

test("shared quotas race safely, recover abandoned leases and preserve the rolling window", async () => {
  let clock = time;
  const server = fakeRedis(() => clock);
  const limits = { concurrency: 2, requestsPerMinute: 3, leaseMs: 10_000 };
  const a = createAdmission(server.client(), "quota", limits);
  const b = createAdmission(server.client(), "quota", limits);
  const results = await Promise.all([a(), b(), a(), b(), a(), b()]);
  assert.equal(results.filter(result => result.release).length, 2);
  const abandoned = results.find(result => result.release)!;
  clock += 10_000;
  const recovered = await b();
  assert(recovered.release);
  await abandoned.release!();
  assert.equal((await b()).retry, 50);
  clock += 50_000;
  assert((await a()).release);
});

test("stale claim revisions, expiry and signing failure cannot overwrite or replay", async () => {
  let clock = time;
  const server = fakeRedis(() => clock);
  const created = (name: string) => ({ ...challengeInput, claim: { name, description: "", agentId: null } });
  const store = createSharedProfileStore(server.client());
  const a = createWalletOwnershipHandler({ store, backend: server.client(), configuredOrigin: origin,
    async verify() { return { method: "eip191", block: null }; } });
  const b = createWalletOwnershipHandler({ store: createSharedProfileStore(server.client()), backend: server.client(),
    configuredOrigin: origin, async verify() { return { method: "eip191", block: null }; } });
  const older = await (await a(post(created("Older")))).json();
  const latest = await (await b(post(created("Latest")))).json();
  assert.equal((await a(post({ action: "verify", token: latest.token, signature: "0x11" }))).status, 200);
  assert.equal((await b(post({ action: "verify", token: older.token, signature: "0x11" }))).status, 409);
  assert.equal((await store.read(origin, proofSampleWallet))?.claim?.name, "Latest");
  assert.equal(await store.read("https://other.test", proofSampleWallet), null);
  const expired = await (await a(post(challengeInput))).json();
  clock += 300_000;
  assert.equal((await b(post({ action: "verify", token: expired.token, signature: "0x11" }))).status, 409);
});

test("storage failure fails closed, preserves records on contention and avoids secret-bearing telemetry", async () => {
  const broken: AtomicStore = { async read() { throw new Error("SECRET-RPC-OR-DB"); }, async swap() { assert.fail("after fault"); } };
  const generation = createProofReportHandler({ backend: broken, async generate() { assert.fail("no RPC during outage"); } });
  const response = await generation(post(audit, key));
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /SECRET|example-random/);

  const server = fakeRedis();
  const store = createSharedProofReportStore(server.client());
  let first = true;
  const retryable = createProofReportHandler({ backend: server.client(), store: { get: store.get, async put(report) {
    if (first) { first = false; throw new Error("disk unavailable"); }
    return store.put(report);
  } }, async generate() { return { status: "ready", envelope: sample }; } });
  assert.equal((await retryable(post(audit, key))).status, 503);
  assert.equal((await retryable(post(audit, key))).status, 201);
  assert.equal((await retryable(post(audit, key))).headers.get("idempotency-replayed"), "true");

  const events: unknown[] = [];
  const observed = observe("report.generate", async (record, _request: Request) => {
    record("replayed");
    return new Response(null, { status: 201 });
  }, event => events.push(event));
  await observed(post(audit, key));
  assert.deepEqual(Object.keys(events[0] as object).sort(), ["durationMs", "event", "operation", "outcome", "status"]);
  assert.doesNotMatch(JSON.stringify(events), /SECRET|example-random|0x03a76/);
});

test("immutable shared reports detect corrupt stored bytes and pilot configuration fails closed", async () => {
  const server = fakeRedis();
  const a = createSharedProofReportStore(server.client());
  const b = createSharedProofReportStore(server.client());
  assert.deepEqual(await Promise.all([a.put(sample), b.put(sample)]), ["saved", "saved"]);
  const backend = server.client();
  const blobKey = "report:" + sample.contentHash;
  const { value } = await backend.read(blobKey);
  assert(value);
  assert(await backend.swap(blobKey, value, JSON.stringify({ ...sample, contentHash: "a".repeat(64) })));
  assert.equal((await createProofExportHandler(b)(sample.contentHash)).status, 503);

  assert.equal(pilotBackend({}).mode, "local");
  assert.throws(() => pilotBackend({ AGENTRAIL_ORIGIN: "https://agentrail.xyz" }));
  assert.throws(() => pilotBackend({ AGENTRAIL_STORAGE: "shared", AGENTRAIL_ORIGIN: "http://agentrail.xyz" }));
  assert.throws(() => createRedisStore("http://insecure.test", "fixture", "multi-worker"));
});

test("an ambiguous completion is replayable and a failed claim write leaves its challenge spent", async () => {
  const server = fakeRedis();
  const backend = server.client();
  let fault: "generation" | "profile" | null = "generation";
  const unreliable: AtomicStore = {
    read: backend.read,
    async swap(name, expected, value, ttl, before) {
      if (fault === "profile" && name.startsWith("profile:")) {
        fault = null;
        throw new Error("backend write rejected");
      }
      const saved = await backend.swap(name, expected, value, ttl, before);
      if (saved && fault === "generation" && name.startsWith("generation-key:") && value?.includes('"state":"complete"')) {
        fault = null;
        throw new Error("backend acknowledged but response was lost");
      }
      return saved;
    },
  };
  let scans = 0;
  const proof = createProofReportHandler({ backend: unreliable, store: createSharedProofReportStore(backend),
    async generate() { scans++; return { status: "ready", envelope: sample }; } });
  assert.equal((await proof(post(audit, key))).status, 503);
  assert.equal((await proof(post(audit, key))).headers.get("idempotency-replayed"), "true");
  assert.equal(scans, 1);

  fault = "profile";
  const store = createSharedProfileStore(unreliable);
  const wallet = createWalletOwnershipHandler({ backend, store, configuredOrigin: origin,
    async verify() { return { method: "eip191", block: null }; } });
  const issued = await (await wallet(post(challengeInput))).json();
  const body = { action: "verify", token: issued.token, signature: "0x11" };
  assert.equal((await wallet(post(body))).status, 503);
  assert.equal((await wallet(post(body))).status, 409);
  assert.equal(await store.read(origin, proofSampleWallet), null);
});

test("shared transport outage fails closed and recovery preserves reports, expiry and single-use claims across workers", async () => {
  let clock = time;
  const server = fakeRedis(() => clock);
  const a = server.client();
  const b = server.client();
  let scans = 0;
  let signatures = 0;
  const proof = (backend: AtomicStore) => createProofReportHandler({ backend, explicit: true,
    store: createSharedProofReportStore(backend), async generate() { scans++; return { status: "ready", envelope: sample }; } });
  const ownership = (backend: AtomicStore) => createWalletOwnershipHandler({ backend, configuredOrigin: origin,
    store: createSharedProfileStore(backend), async verify() { signatures++; return { method: "eip191", block: null }; } });
  assert.equal((await proof(a)(post(audit, key))).status, 201);
  const old = await (await ownership(a)(post(challengeInput))).json();
  assert.equal(typeof old.token, "string");
  const redeem = (token: string) => post({ action: "verify", token, signature: "0x11" });
  server.setAvailable(false);
  for (const worker of [a, b]) {
    const response = await proof(worker)(post(audit, key));
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /fixture-private-outage/);
    assert.equal((await ownership(worker)(redeem(old.token))).status, 503);
    assert.equal((await createProofExportHandler(createSharedProofReportStore(worker), undefined, worker)(sample.contentHash)).status, 503);
  }
  assert.equal(scans, 1);
  assert.equal(signatures, 0);
  clock += 301_000;
  server.setAvailable(true);
  const resumed = await proof(b)(post(audit, key));
  assert.equal(resumed.headers.get("idempotency-replayed"), "true");
  assert.equal((await resumed.json()).envelope.contentHash, sample.contentHash);
  assert.equal((await ownership(b)(redeem(old.token))).status, 409);
  const fresh = await (await ownership(b)(post(challengeInput))).json();
  assert.equal((await ownership(a)(redeem(fresh.token))).status, 200);
  assert.equal((await ownership(b)(redeem(fresh.token))).status, 409);
  assert.equal(scans, 1);
  assert.equal(signatures, 1);
});
