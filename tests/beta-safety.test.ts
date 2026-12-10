import assert from "node:assert/strict";
import { test } from "node:test";
import { PHASE_PRODUCTION_SERVER } from "next/constants";
import { createWalletOwnershipHandler } from "../lib/identity/wallet-ownership";
import { lookupAuditedPerformance } from "../lib/performance/audit";
import { proofReportGenerate, proofSampleWallet } from "../lib/proof-reports/contract";
import { createProofReportHandler } from "../lib/proof-reports/http";
import { generateProofReport } from "../lib/proof-reports/report";
import { readPublicProofReport, type ProofReportStore } from "../lib/proof-reports/store";
import { createAdmission } from "../lib/storage/admission";
import { createMemoryStore } from "../lib/storage/atomic";
import { configuredOrigin, deploymentConfig, walletRefreshStagingAllowed } from "../lib/storage/deployment";
import { pilotPrincipal, pilotSession, requirePilotIngress } from "../lib/storage/ingress";
import { withPageWork } from "../lib/storage/page-evidence";
import { createPilotSessionHandler } from "../lib/storage/pilot-session";
import { reportGenerationControl } from "../lib/storage/report-backend";
import { createDailyReportBudget, reportGenerationOpen } from "../lib/storage/report-admission";
import { pilotBackend } from "../lib/storage/runtime";
import nextConfig from "../next.config";

const origin = "https://agentrail.test";
const host = "agentrail.test";
const time = Date.parse("2026-11-21T23:59:00Z");
const env = {
  NODE_ENV: "production", AGENTRAIL_DEPLOYMENT: "hosted", AGENTRAIL_STORAGE: "postgres", AGENTRAIL_ORIGIN: origin,
  AGENTRAIL_DATABASE_URL: "postgresql://agentrail_runtime:fixture@database.invalid:6543/postgres",
  AGENTRAIL_STORAGE_NAMESPACE: "beta-test", AGENTRAIL_PILOT_KEYS: JSON.stringify({ tester: { key: "ab".repeat(32), capabilities: ["reportGeneration"] } }),
  AGENTRAIL_X402_MODE: "off", AGENTRAIL_X402_LIVE_ENABLED: "false",
};
const audit = { wallet: proofSampleWallet, source: "audit" };
const sample = generateProofReport({ ...lookupAuditedPerformance(proofSampleWallet)!, generatedAt: new Date(time).toISOString() });
const emptyStore: ProofReportStore = { async get() { return null; }, async put() { return "saved"; } };

const credential = "tester." + "ab".repeat(32);
function post(path: string, body: unknown, extra: Record<string, string> = {}) {
  const headers = new Headers({ "content-type": "application/json", host, origin, ...extra });
  return new Request(origin + path, { method: "POST", body: JSON.stringify(body), headers });
}

test("hosted startup requires explicit PostgreSQL, exact origin, pilot policy and x402 off", () => {
  assert.throws(() => pilotBackend({ NODE_ENV: "production" }), /AGENTRAIL_DEPLOYMENT/);
  assert.equal(pilotBackend({ NODE_ENV: "production", AGENTRAIL_DEPLOYMENT: "local" }).mode, "local");
  assert.equal(pilotBackend(env).mode, "shared");
  assert.deepEqual(deploymentConfig(env).features, {
    liveScans: false, reportGeneration: false, walletSigning: false, identityPublication: false,
  });
  for (const name of ["AGENTRAIL_ORIGIN", "AGENTRAIL_STORAGE", "AGENTRAIL_PILOT_KEYS", "AGENTRAIL_DATABASE_URL",
    "AGENTRAIL_STORAGE_NAMESPACE", "AGENTRAIL_X402_LIVE_ENABLED", "AGENTRAIL_X402_MODE"]) {
    assert.throws(() => pilotBackend({ ...env, [name]: undefined }), name);
  }
  assert.throws(() => pilotBackend({ ...env, AGENTRAIL_ORIGIN: origin + "/" }), /exact HTTPS origin/);
  assert.throws(() => pilotBackend({ ...env, AGENTRAIL_DATABASE_URL: env.AGENTRAIL_DATABASE_URL + "?sslmode=disable" }), /AGENTRAIL_DATABASE_URL/);
  for (const mode of ["mock", "cdp", "recovery"]) {
    assert.throws(() => pilotBackend({ ...env, AGENTRAIL_X402_MODE: mode }), /x402 explicitly off/);
  }
  for (const value of ["ab".repeat(32), { key: "ab".repeat(32), capabilities: [] },
    { key: "ab".repeat(32), capabilities: ["liveScans", "liveScans"] },
    { key: "ab".repeat(32), capabilities: ["constructor"] }]) {
    assert.throws(() => pilotBackend({ ...env, AGENTRAIL_PILOT_KEYS: JSON.stringify({ tester: value }) }), /AGENTRAIL_PILOT_KEYS/);
  }
  assert.throws(() => pilotBackend({ ...env, AGENTRAIL_BETA_LIVE_SCANS: "true" }), /BASE_RPC_URL/);
  assert.throws(() => pilotBackend({ ...env, AGENTRAIL_BETA_WALLET_SIGNING: "true" }), /BASE_RPC_URL/);
  assert.throws(() => pilotBackend({ ...env, AGENTRAIL_BETA_REPORT_GENERATION: "1" }), /true or false/);
  assert.throws(() => pilotBackend({ ...env, AGENTRAIL_BETA_MAX_REPORTS: "10001" }), /budget/);
  assert.throws(() => pilotBackend({ ...env, AGENTRAIL_BETA_REPORT_GENERATION: "true", AGENTRAIL_PILOT_KEYS: "{}" }), /AGENTRAIL_PILOT_KEYS/);
});

test("Vercel previews accept only their own deployment origin and default to closed features", () => {
  const preview = { ...env, VERCEL_ENV: "preview", VERCEL_URL: "agentrail-fixture.vercel.app" };
  assert.throws(() => deploymentConfig(preview), /preview deployment URL/);
  const scoped = { ...preview, AGENTRAIL_ORIGIN: undefined };
  const config = deploymentConfig(scoped);
  assert.equal(config.kind === "hosted" && config.origin, "https://agentrail-fixture.vercel.app");
  assert.throws(() => deploymentConfig({ ...scoped, AGENTRAIL_DEPLOYMENT: "local" }), /require AGENTRAIL_DEPLOYMENT=hosted/);
  assert.equal(config.features.reportGeneration, false);
});

test("isolated mock report previews can keep one exact branch origin across deployments", () => {
  const branch = "agentrail-git-report-staging-team.vercel.app";
  const staging = { ...env, VERCEL_ENV: "preview", VERCEL_TARGET_ENV: "preview",
    VERCEL_URL: "agentrail-first-build.vercel.app", VERCEL_BRANCH_URL: branch, AGENTRAIL_ORIGIN: "https://" + branch,
    AGENTRAIL_WALLET_REFRESH_MODE: "staging-mock", AGENTRAIL_WALLET_REFRESH_STAGING_MOCK: "1",
    AGENTRAIL_WALLET_REPORT_MOCK: "1", AGENTRAIL_WALLET_REPORT_STAGING_BRANCH_ORIGIN: "1",
    AGENTRAIL_STORAGE_NAMESPACE: "staging-report-test" };
  assert.equal(walletRefreshStagingAllowed(staging), true);
  for (const deployment of [staging, { ...staging, VERCEL_URL: "agentrail-second-build.vercel.app" }]) {
    const config = deploymentConfig(deployment);
    assert.equal(config.kind === "hosted" && config.host, branch);
    assert.equal(configuredOrigin(deployment), "https://" + branch);
  }
  for (const blocked of [{ VERCEL_TARGET_ENV: "production" }, { VERCEL_ENV: "production" },
    { AGENTRAIL_STORAGE_NAMESPACE: "production" }, { AGENTRAIL_X402_LIVE_ENABLED: "true" },
    { AGENTRAIL_WALLET_REFRESH_STAGING_MOCK: undefined }]) {
    assert.equal(walletRefreshStagingAllowed({ ...staging, ...blocked }), false);
  }
  assert.throws(() => deploymentConfig({ ...staging, AGENTRAIL_ORIGIN: "https://agentrail-default.vercel.app" }));
  assert.throws(() => deploymentConfig({ ...staging, VERCEL_BRANCH_URL: undefined }));
  assert.throws(() => deploymentConfig({ ...staging, AGENTRAIL_WALLET_REPORT_STAGING_BRANCH_ORIGIN: undefined }));
});

test("Next.js production configuration invokes the startup preflight", () => {
  const environment: Record<string, string | undefined> = process.env;
  const saved = { NODE_ENV: environment.NODE_ENV, AGENTRAIL_DEPLOYMENT: environment.AGENTRAIL_DEPLOYMENT };
  try {
    environment.NODE_ENV = "development";
    delete environment.AGENTRAIL_DEPLOYMENT;
    assert.throws(() => nextConfig(PHASE_PRODUCTION_SERVER), /AGENTRAIL_DEPLOYMENT/);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete environment[key];
      else environment[key] = value;
    }
  }
});

test("pilot boundary rejects legacy metadata, wrong host, disabled features and invalid credentials", async () => {
  const path = proofReportGenerate;
  const disabled = deploymentConfig(env);
  const enabled = deploymentConfig({ ...env, AGENTRAIL_BETA_REPORT_GENERATION: "true" });
  assert.equal(enabled.kind, "hosted");
  const headers = { authorization: "Bearer " + credential };
  const { cookie: session } = pilotSession(credential, enabled, time)!;
  assert.match(session, /; Secure; HttpOnly; SameSite=Strict$/);
  const cookie = session.split(";")[0];
  assert.equal(pilotPrincipal(post(path, audit, { cookie }).headers, enabled, time), "tester");
  assert.equal(pilotPrincipal(post(path, audit, { cookie }).headers, enabled, time + 3_600_000), null);
  assert.equal(pilotPrincipal(post(path, audit, { cookie: cookie + "; " + cookie }).headers, enabled, time), null);
  assert.equal(pilotPrincipal(post(path, audit, { cookie }).headers,
    deploymentConfig({ ...env, AGENTRAIL_PILOT_KEYS: "{}" }), time), null);

  let entered = 0;
  const handler = async () => { entered++; return new Response(null, { status: 204 }); };
  const store = createMemoryStore();
  const protect = requirePilotIngress(handler, "reportGeneration", enabled, store);
  for (const key of ["agentrail-gateway-timestamp", "agentrail-gateway-signature", "agentrail-ingress-token", "agentrail-pilot-subject"]) {
    assert.equal((await protect(post(path, audit, { ...headers, [key]: "fixture" }))).status, 403);
  }
  const deniedHeaders: Record<string, string>[] = [{}, { ...headers, host: "other.test" }, { ...headers, origin: "https://other.test" },
    { authorization: "Bearer tester." + "ac".repeat(32) }, { cookie, origin: "null" }];
  for (const extra of deniedHeaders) {
    assert.equal((await protect(post(path, audit, extra))).status, 403);
  }
  for (const feature of ["liveScans", "reportGeneration", "walletSigning", "identityPublication"] as const) {
    const rejected = await requirePilotIngress(handler, feature, disabled, store)(post(path, audit, headers));
    assert.equal(rejected.status, 503);
    assert.equal((await rejected.json()).error.code, "BETA_FEATURE_DISABLED");
  }
  assert.equal(entered, 0);
  assert.equal((await protect(post(path, audit, headers))).status, 204);
  for (let i = 1; i < 30; i++) assert.equal((await protect(post(path, audit, headers))).status, 204);
  const secondInstance = requirePilotIngress(handler, "reportGeneration", enabled, store);
  assert.equal((await secondInstance(post(path, audit, headers))).status, 429);
  assert.equal(entered, 30);
});

test("reports refuse disabled sources and identity before generation and obey shared pause and UTC budget", async () => {
  let now = time;
  const backend = createMemoryStore(() => now);
  const reserveDaily = createDailyReportBudget(backend, 1);
  let generated = 0;
  const handler = createProofReportHandler({
    explicit: true, backend, store: emptyStore, liveScans: false, identityPublication: false,
    reserveDaily, generationOpen: () => reportGenerationOpen(backend),
    async generate() { generated++; return { status: "ready", envelope: sample }; },
  });
  const submit = (body: unknown = audit) => handler(post(proofReportGenerate, body));
  assert.equal((await (await submit({ ...audit, source: "live", from: "1", to: "1" })).json()).error.code, "live-disabled");
  assert.equal((await (await submit({ ...audit, includeIdentity: true })).json()).error.code, "identity-disabled");
  assert.equal((await (await submit()).json()).error.code, "generation-paused");
  assert.equal(generated, 0);
  await backend.swap(reportGenerationControl, null, "open");
  const concurrent = await Promise.all([submit(), submit({ ...audit, wallet: "0x0000000000000000000000000000000000000001" })]);
  assert.deepEqual(concurrent.map(response => response.status).sort(), [201, 429]);
  assert.equal(concurrent.find(response => response.status === 429)?.headers.get("Retry-After"), "60");
  assert.equal(generated, 1);
  now += 60_000;
  assert.equal((await submit()).status, 201);
  await backend.swap(reportGenerationControl, "open", "paused");
  assert.equal((await (await submit()).json()).error.code, "generation-paused");
  assert.equal(generated, 2);
});

test("identity controls cover existing report disclosure and old claim challenges", async () => {
  const identity = { ownership: { status: "unverified" }, claim: null, registry: { status: "not-requested" } } as const;
  const report = generateProofReport({ ...lookupAuditedPerformance(proofSampleWallet)!, generatedAt: new Date(time).toISOString(), identity });
  const store = { ...emptyStore, async get() { return report; } };
  assert.equal(await readPublicProofReport(report.contentHash, store, false), null);
  assert.deepEqual(await readPublicProofReport(report.contentHash, store, true), report);
  const backend = createMemoryStore(() => time);
  let verified = 0;
  const options = {
    backend, configuredOrigin: origin,
    store: { async read() { return null; }, async write() { throw new Error("Unexpected claim write"); } },
    async verify() { verified++; return null; },
  };
  const path = "/api/v1/wallet-ownership";
  const claim = { action: "challenge", chainId: 8453, wallet: proofSampleWallet,
    claim: { name: "Fixture", description: "", agentId: "" } };
  const enabled = createWalletOwnershipHandler(options);
  const disabled = createWalletOwnershipHandler({ ...options, publish: false });
  assert.equal((await disabled(post(path, claim))).status, 503);
  const issued = await enabled(post(path, claim));
  assert.equal(issued.status, 200);
  const { token } = await issued.json();
  assert.equal((await disabled(post(path, { action: "verify", token, signature: "0x01" }))).status, 503);
  assert.equal(verified, 0);
});

test("scoped pilot access gates API and server-rendered work without upgrading an old session", async () => {
  const flags = { AGENTRAIL_BETA_LIVE_SCANS: "true", AGENTRAIL_BETA_WALLET_SIGNING: "true",
    AGENTRAIL_BETA_REPORT_GENERATION: "true", AGENTRAIL_BETA_IDENTITY_PUBLICATION: "true",
    BASE_RPC_URL: "https://rpc.invalid" };
  const config = deploymentConfig({ ...env, ...flags });
  assert.equal(config.kind, "hosted");
  const current = pilotSession(credential, config)!;
  const cookie = current.cookie.split(";")[0];
  const bearer = { authorization: "Bearer " + credential };
  const store = createMemoryStore();
  const handle = async () => new Response(null, { status: 204 });
  const admit = createAdmission(store, "fixture-page", { concurrency: 1, leaseMs: 1_000 });
  const methods: Record<string, string>[] = [bearer, { cookie }];
  for (const auth of methods) {
    for (const feature of ["liveScans", "walletSigning", "identityPublication"] as const) {
      assert.equal((await requirePilotIngress(handle, feature, config, store)(post(proofReportGenerate, audit, auth))).status, 403);
    }
    assert.equal((await requirePilotIngress(handle, "reportGeneration", config, store)(post(proofReportGenerate, audit, auth))).status, 204);
    for (const feature of ["liveScans", "identityPublication"] as const) {
      assert.equal(await withPageWork(new Headers({ host, ...auth }), feature, admit, async () => "loaded", "unavailable", config, store),
        "unavailable");
    }
  }

  const updated = deploymentConfig({ ...env, ...flags, AGENTRAIL_PILOT_KEYS: JSON.stringify({
    tester: { key: "ab".repeat(32), capabilities: ["liveScans", "identityPublication"] },
  }) });
  assert.equal(await withPageWork(new Headers({ host, cookie }), "liveScans", admit, async () => "loaded", "unavailable", updated, store),
    "unavailable");
  assert.equal(await withPageWork(new Headers({ host, ...bearer }), "liveScans", admit, async () => "loaded", "unavailable", updated, store),
    "loaded");
  assert.equal(await withPageWork(new Headers({ host, ...bearer }), "identityPublication", admit, async () => "loaded", "unavailable", updated, store),
    "loaded");
});

test("nested report and wallet operations require their own capabilities", async () => {
  const config = deploymentConfig({ ...env, AGENTRAIL_BETA_LIVE_SCANS: "true", AGENTRAIL_BETA_WALLET_SIGNING: "true",
    AGENTRAIL_BETA_REPORT_GENERATION: "true", AGENTRAIL_BETA_IDENTITY_PUBLICATION: "true", BASE_RPC_URL: "https://rpc.invalid",
    AGENTRAIL_PILOT_KEYS: JSON.stringify({
      tester: { key: "ab".repeat(32), capabilities: ["reportGeneration", "walletSigning"] },
      writer: { key: "cd".repeat(32), capabilities: ["reportGeneration", "walletSigning", "identityPublication"] },
      auditor: { key: "ef".repeat(32), capabilities: ["reportGeneration", "liveScans", "identityPublication"] },
    }),
  });
  const store = createMemoryStore(() => time);
  const headers = { authorization: "Bearer " + credential };
  const publisher = { authorization: "Bearer writer." + "cd".repeat(32) };
  const allowedLive: (boolean | undefined)[] = [];
  const reports = requirePilotIngress(createProofReportHandler({ explicit: true, backend: store, store: emptyStore,
    async generate(_input, _host, allowLive) { allowedLive.push(allowLive); return { status: "ready", envelope: sample }; },
  }), "reportGeneration", config, store);
  const submit = (input: object, auth = headers) => reports(post(proofReportGenerate, input, auth));
  assert.equal((await (await submit({ ...audit, source: "live" })).json()).error.code, "live-disabled");
  assert.equal((await (await submit({ ...audit, includeIdentity: true })).json()).error.code, "identity-disabled");
  assert.equal((await submit({ ...audit, includeIdentity: true }, publisher)).status, 201);
  assert.deepEqual(allowedLive, [false]);
  const keyed = { "idempotency-key": "scoped-identity-1" };
  assert.equal((await submit({ ...audit, includeIdentity: true }, { ...keyed, authorization: "Bearer auditor." + "ef".repeat(32) })).status, 201);
  assert.equal((await submit({ ...audit, includeIdentity: true }, { ...keyed, ...publisher })).status, 409);
  assert.deepEqual(allowedLive, [false, true]);

  const wallets = requirePilotIngress(createWalletOwnershipHandler({
    backend: store, configuredOrigin: origin,
    store: { async read() { return null; }, async write() { throw new Error("Unexpected write"); } },
    async verify() { throw new Error("Unexpected signature check"); },
  }), "walletSigning", config, store);
  const path = "/api/v1/wallet-ownership";
  const challenge = { action: "challenge", wallet: proofSampleWallet, chainId: 8453 };
  const claim = { ...challenge, claim: { name: "Fixture", description: "", agentId: "" } };
  assert.equal((await wallets(post(path, challenge, headers))).status, 200);
  assert.equal((await wallets(post(path, claim, headers))).status, 403);
  const issued = await wallets(post(path, claim, publisher));
  assert.equal(issued.status, 200);
  const { token } = await issued.json();
  assert.equal((await wallets(post(path, { action: "verify", token, signature: "0x01" }, headers))).status, 403);
});

test("exhausted failed sign-in budget cannot consume successful session quotas", async () => {
  const config = deploymentConfig({ ...env, AGENTRAIL_PILOT_KEYS: JSON.stringify({
    tester: { key: "ab".repeat(32), capabilities: ["reportGeneration"] },
    reader: { key: "cd".repeat(32), capabilities: ["liveScans"] },
  }) });
  const store = createMemoryStore(() => time);
  const signIn = createPilotSessionHandler(config, store);
  const anotherInstance = createPilotSessionHandler(config, store);
  const form = (key: string) => new Request(origin + "/api/v1/pilot-session", {
    method: "POST", headers: { host, origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ credential: key }),
  });
  for (let i = 0; i < 30; i++) {
    const invalid = await signIn(form("tester." + "00".repeat(32)));
    assert.equal(invalid.status, 403);
    assert.equal(invalid.headers.has("Set-Cookie"), false);
  }
  assert.equal((await anotherInstance(form("tester." + "00".repeat(32)))).status, 429);
  for (let i = 0; i < 6; i++) {
    const valid = await anotherInstance(form(credential));
    assert.equal(valid.status, 303);
    assert.ok(valid.headers.has("Set-Cookie"));
  }
  assert.equal((await signIn(form(credential))).status, 429);
  assert.equal((await signIn(form("reader." + "cd".repeat(32)))).status, 303);
  const unavailable = createPilotSessionHandler(config, {
    ...store, async read() { throw new Error("database down"); },
  });
  const failed = await unavailable(form(credential));
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.has("Set-Cookie"), false);
});
