import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { decodePayment } from "../lib/payments/protocol";
import { createRefreshJobs } from "../lib/wallet-refresh/jobs";
import { localRefreshStore } from "../lib/wallet-refresh/local-store";
import type { Checkpoint, PublicJob, WorkerResult } from "../lib/wallet-refresh/model";
import { createRefreshRoute } from "../lib/wallet-refresh/route";
import { localRefreshSettlement, mockRefundHash } from "../lib/wallet-refresh/settlement";

const origin = "http://127.0.0.1:3000";
const path = "/api/v1/wallet-report";
const wallet = "0x3e1fe6c4e81b9f59912b0b9074e71dd2f1a61919";
const payer = `0x${"44".repeat(20)}` as const;
const target = 63_553_821;
const hasAuditFixture = existsSync(".agentrail/data/wallet-refresh-phase4d/SHA256SUMS");

function python<T>(args: string[], input?: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-B", ...args], { stdio: ["pipe", "pipe", "inherit"] });
    const parts: Buffer[] = [];
    child.stdout.on("data", (part: Buffer) => parts.push(part));
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error(`Fixture worker exited with status ${code}.`));
      try { resolve(JSON.parse(Buffer.concat(parts).toString("utf8")) as T); } catch (error) { reject(error); }
    });
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "agentrail-paid-report-"));
  const db = join(folder, "state.sqlite");
  const connections: ReturnType<typeof localRefreshStore>[] = [];
  t.after(() => {
    for (const connection of connections) connection.close();
    rmSync(folder, { recursive: true, force: true });
  });
  let now = 1_800_000_000_000;
  function connect() {
    const store = localRefreshStore(db, () => now);
    connections.push(store);
    const jobs = createRefreshJobs(store);
    const checkout = localRefreshSettlement(store, jobs, origin, "50000");
    const routes = createRefreshRoute({ jobs, origin, checkout, report: { amount: "100000", fixtureWallet: wallet } });
    return { store, jobs, routes, checkout };
  }
  const post = (body: object, cookie = "") => new Request(origin + path, {
    method: "POST", headers: { host: new URL(origin).host, origin, cookie,
      "content-type": "application/json", "idempotency-key": "report-pilot-1" }, body: JSON.stringify(body),
  });
  const get = (id?: string, cookie = "") => new Request(origin + path + "?" +
    new URLSearchParams({ wallet, ...(id && { job: id }) }), { headers: { host: new URL(origin).host, cookie } });
  const transport = connect();
  const { jobs, routes } = transport;
  const request = { action: "request", wallet };
  async function setup(checkpoint: Checkpoint, pin: (claim: Awaited<ReturnType<typeof jobs.claim>>) => WorkerResult | Promise<WorkerResult>) {
    assert(await jobs.seed(checkpoint));
    const session = await routes.POST(post(request));
    assert.equal(session.status, 428);
    const cookie = session.headers.get("set-cookie")!.split(";")[0];
    const init = await routes.POST(post(request, cookie));
    assert.equal(init.status, 202);
    const { id } = await init.json() as PublicJob;
    assert.equal((await (await routes.POST(post(request, cookie))).json()).id, id);
    assert.equal((await routes.GET(get(id))).status, 404);
    assert.equal((await routes.POST(post({ action: "checkout", wallet, job: id, mockPayer: payer }, cookie))).status, 409);
    const claim = await jobs.claim(wallet);
    const pinned = await pin(claim);
    assert(await jobs.finish(wallet, claim!, pinned));
    return { cookie, id, request: { action: "checkout", wallet, job: id } };
  }
  return { ...transport, connect, get, post, setup, folder, advance(ms: number) { now += ms; } };
}

test("paid seven-day report replays the full active-wallet evidence, publishes partials, and resumes after worker lease loss", {
  skip: !hasAuditFixture && "Restore the local Phase 4D audit dataset to run the historical RPC replay.",
}, async t => {
  const f = fixture(t);
  const cohort = await python<Checkpoint[]>(["scripts/wallet-refresh-worker.py", "seed"]);
  assert.equal(cohort.length, 87);
  const checkpoint = cohort.find(state => state.wallet === wallet)!;
  const run = (claim: Awaited<ReturnType<typeof f.jobs.claim>>) => python<WorkerResult>(
    ["scripts/wallet-report-worker.py", f.folder, "historical-fixture"], claim);
  const job = await f.setup(checkpoint, run);
  const quoteResponse = await f.routes.POST(f.post(job.request, job.cookie));
  assert.equal(quoteResponse.status, 402);
  const { accepts: [terms], resource } = decodePayment(quoteResponse.headers.get("payment-required")!) as {
    accepts: [{ amount: string; payTo: string; network: string; extra: { quoteId: string } }]; resource: { url: string };
  };
  const pinned = await (await f.routes.GET(f.get(job.id, job.cookie))).json() as PublicJob;
  assert.equal(pinned.period?.target.block, target);
  assert.equal(pinned.period!.targetTime - pinned.period!.cutoff, 604_800);
  assert.equal(terms.amount, "100000");
  assert.equal(terms.network, "eip155:8453");
  assert.equal(terms.payTo, pinned.reportTerms?.recipient);
  assert.equal(terms.extra.quoteId, job.id.replaceAll("-", ""));
  assert.equal(resource.url, `${origin}${path}?wallet=${wallet}&job=${job.id}`);
  const pay = () => f.routes.POST(f.post({ ...job.request, mockPayer: payer }, job.cookie));
  const firstPayment = await pay();
  assert.equal(firstPayment.status, 202);
  assert(firstPayment.headers.has("payment-response"));
  const repeat = await pay();
  assert.equal(repeat.status, 202);
  assert.equal(repeat.headers.has("payment-response"), false);
  assert.equal((await repeat.json()).payer, payer);
  assert.equal((await f.routes.POST(f.post({ ...job.request, mockPayer: payer }))).status, 404);
  assert.equal((await f.jobs.publicReport(wallet))?.report, null);

  const abandoned = await f.jobs.claim(wallet);
  const partial = await run(abandoned);
  assert.equal(partial.kind, "report-stage");
  assert.equal(await f.jobs.claim(wallet), null);
  f.advance(100_001);
  const { jobs } = f.connect();
  const recovered = await jobs.claim(wallet);
  assert.equal(recovered?.job.id, job.id);
  assert.equal(await f.jobs.finish(wallet, abandoned!, partial), false);
  assert(await jobs.finish(wallet, recovered!, partial));
  const published = await (await f.routes.GET(f.get())).json();
  assert.equal(published.report.source, "historical-fixture");
  assert.equal(published.report.status, "in_progress");
  assert.equal(published.report.report.coverage.candidates_processed, 30);
  assert.equal(published.report.report.buys, 1);
  const hosted = createRefreshRoute({ jobs, origin, checkout: null, report: { amount: "100000" },
    hosted: { canReadWallet: () => true, authorize: headers => headers.get("authorization") === "test-pilot" } });
  assert.equal((await hosted.GET(f.get())).status, 404);
  const pilotRequest = f.get();
  pilotRequest.headers.set("authorization", "test-pilot");
  assert.equal((await (await hosted.GET(pilotRequest)).json()).report.source, "historical-fixture");
  assert(!JSON.stringify(published).includes(job.id));
  assert(!JSON.stringify(published).includes(payer));
  assert(!JSON.stringify(published).includes(terms.payTo));

  const last = await f.connect().jobs.claim(wallet);
  assert(last);
  assert(await jobs.finish(wallet, last, await run(last)));
  const final = (await jobs.publicReport(wallet))?.report;
  assert.equal(final?.status, "fulfilled");
  assert.equal(final?.report.coverage.candidates_processed, 55);
  assert.equal(final?.report.coverage.unresolved, 50);
  assert.equal(final?.report.buys, 4);
  assert.equal(final?.report.sells, 1);
  assert.equal(final?.report.volume_usdc_raw, "50246195");
  assert.equal(final?.report.realized_usdc_raw_exact, null);
  assert.equal(final?.report.coverage.opening_available, 415);
  assert.equal((await jobs.public(wallet))?.result?.through, checkpoint.header.block);
  assert.equal((await (await f.routes.GET(f.get("latest", job.cookie))).json()).phase, "complete");
});

test("a finished candidate traversal with missing evidence retries the same paid job and requires a full refund", async t => {
  const f = fixture(t);
  const opening = { block: 60_529_821, hash: "0x" + "aa".repeat(32) };
  const checkpoint = { wallet, header: opening, inventory: {}, bindings: { "1": wallet },
    versions: { catalog_sha256: "catalog", classifier_sha256: "classifier" } };
  const period = { opening, target: { block: target, hash: "0x" + "bb".repeat(32) }, cutoff: 1_800_000_000,
    targetTime: 1_800_604_800, source: "historical-fixture" as const };
  const { request, cookie, id } = await f.setup(checkpoint, () => ({ kind: "report-pin", period }));
  assert.equal((await f.routes.POST(f.post({ ...request, mockPayer: payer }, cookie))).status, 202);
  const report = {
    version: 1, wallet, checkpoint_advanced: false, stage_status: "finished", analyzed_at: "2026-11-29T00:00:00Z",
    from_block: opening.block + 1, through_block: target, target_hash: period.target.hash,
    start_timestamp: period.cutoff, target_timestamp: period.targetTime, buys: 0, sells: 0, sales_with_basis: 0,
    volume_usdc_raw: "0", realized_usdc_raw_exact: null, trades: [], positions: [], coverage: {
      discovery: "indexed_terminal", indexed_pages: { fromAddress: 1, toAddress: 1 }, indexed_transfers: 1,
      candidates: 1, candidates_processed: 1, canonical_receipts: 0, evidence_failures: 1, unresolved: 1,
      registry: "known_ids_reconciled", direct_transfers: 0, opening_available: 0, current_available: 0,
      inventory_reconciled: 0, catalog_size: 435, realized: "unavailable", unrealized: "trusted_prices_unavailable",
      full_chain_completeness: false,
    },
  };
  for (let i = 0; i < 3; i++) {
    const { jobs } = f.connect();
    const claim = await jobs.claim(wallet);
    assert.equal(claim?.job.id, id);
    assert(await jobs.finish(wallet, claim!, { kind: "report-stage", report }));
    f.advance(3_001);
  }
  assert.equal((await f.jobs.publicReport(wallet))?.report?.status, "incomplete");
  assert.equal((await f.jobs.public(wallet))?.result?.through, opening.block);
  const [refund] = await f.jobs.refunds(wallet, id);
  assert.equal(refund.job.refund, "due");
  assert.equal(refund.intent.payer, payer);
  assert.equal(refund.intent.amount, "100000");
  const hash = mockRefundHash({ from: refund.intent.recipient, to: payer, amount: refund.intent.amount });
  assert.equal(await f.checkout.refund(wallet, id, "reserve", hash), "reserved");
  assert.equal(await f.checkout.refund(wallet, id, "confirm", hash), "refunded");
  assert.equal(await f.checkout.refund(wallet, id, "confirm", hash), "refunded");
  assert.equal((await (await f.routes.GET(f.get(id, cookie))).json()).refund, "refunded");
});
