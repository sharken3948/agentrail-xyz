import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPaymentGate } from "../lib/payments/gate";
import { createMockFacilitator, mockSignature, mockTransaction } from "../lib/payments/mock";
import { decodePayment, encodeHeader, prices, type Payload } from "../lib/payments/protocol";
import { mockRecipient } from "../lib/payments/recipient";
import { createRefreshJobs } from "../lib/wallet-refresh/jobs";
import { localRefreshStore } from "../lib/wallet-refresh/local-store";
import { emptyTotals, type Checkpoint, type Header, type PublicJob } from "../lib/wallet-refresh/model";
import { createRefreshRoute } from "../lib/wallet-refresh/route";

const origin = "http://127.0.0.1:3000";
const path = "/api/v1/wallet-refresh";
const wallet = `0x${"11".repeat(20)}`;
const payer = `0x${"22".repeat(20)}` as const;
const token = `0x${"33".repeat(20)}`;
const unseeded = `0x${"44".repeat(20)}`;
const opening = { block: 100, hash: "0x" + "aa".repeat(32) };
const target = { block: 220, hash: "0x" + "bb".repeat(32) };
const checkpoint: Checkpoint = {
  wallet, header: opening, bindings: { "1": wallet }, versions: { catalog_sha256: "catalog", classifier_sha256: "class" },
  inventory: { [token]: { balance_raw: "10", decimals: 8, multiplier_wad: "1000000000000000000",
    lots: [{ raw: "4", basis: "17/3" }, { raw: "6", basis: null }] } },
};

function fixture(t: { after(fn: () => void): void }, rejectSettlement = false) {
  const dir = mkdtempSync(join(tmpdir(), "agentrail-refresh-test-"));
  let now = 1_800_000_000_000;
  const db = join(dir, "jobs.sqlite");
  const store = localRefreshStore(db, () => now);
  const jobs = createRefreshJobs(store);
  const contender = localRefreshStore(db, () => now);
  const worker = createRefreshJobs(contender);
  const mock = createMockFacilitator();
  const gate = createPaymentGate({
    mode: "mock", origin, backend: store, prices: { ...prices, "wallet-refresh": "50000" },
    recipient: mockRecipient, facilitator: rejectSettlement ? {
      verify: mock.verify, async settle() { return { status: "rejected" }; },
    } : mock,
    async confirm({ transaction, payer, nonce, requirements }) {
      return transaction === mockTransaction(payer, requirements.payTo, nonce) ? "confirmed" : "failed";
    },
  });
  t.after(() => { store.close(); contender.close(); rmSync(dir, { recursive: true, force: true }); });
  const checkout = { gate, store };
  const routes = createRefreshRoute({ jobs, origin, checkout });

  function post(input: object, cookie = "", extra: HeadersInit = {}) {
    return new Request(origin + path, { method: "POST", headers: {
      host: new URL(origin).host, origin, cookie, "content-type": "application/json", "idempotency-key": "refresh-key-one", ...extra,
    }, body: JSON.stringify(input) });
  }
  const get = (wallet: string, id?: string, cookie = "") => new Request(origin + path + "?" +
    new URLSearchParams({ wallet, ...(id && { job: id }) }), { headers: { host: new URL(origin).host, cookie } });
  async function session() {
    const response = await routes.POST(post({ action: "request", wallet }));
    assert.equal(response.status, 428);
    assert.match(response.headers.get("set-cookie")!, /HttpOnly; SameSite=Strict/);
    return response.headers.get("set-cookie")!.split(";")[0];
  }
  async function request(cookie: string) {
    const output = await routes.POST(post({ action: "request", wallet }, cookie));
    assert.equal(output.status, 202);
    return output.json() as Promise<PublicJob>;
  }
  return { jobs, worker, routes, checkout, db, post, get, session, request, now: () => now,
    tick(ms: number) { now += ms; } };
}

test("third parties get one pinned mock quote and only its confirmed payer can enqueue it", async t => {
  const f = fixture(t);
  await f.jobs.seed(checkpoint);
  const alice = await f.session(), bob = await f.session();
  assert.equal((await f.routes.POST(f.post({ action: "request", wallet }, alice, { origin: "https://foreign.invalid" }))).status, 403);
  assert.equal((await f.routes.POST(f.post({ action: "request", wallet: unseeded }, alice))).status, 404);
  assert.equal((await f.routes.POST(f.post({ action: "request", wallet, payer }, alice))).status, 400);

  const create = { action: "request", wallet };
  const otherRoute = createRefreshRoute({ jobs: f.worker, origin, checkout: f.checkout });
  const concurrent = await Promise.all([f.routes.POST(f.post(create, alice)), otherRoute.POST(f.post(create, bob))]);
  assert.deepEqual(concurrent.map(response => response.status).sort(), [202, 409]);
  const winner = concurrent[0].status === 202 ? alice : bob;
  const outsider = winner === alice ? bob : alice;
  const initial = await concurrent.find(response => response.status === 202)!.json() as PublicJob;
  assert.equal((await f.request(winner)).id, initial.id);
  assert.equal((await f.routes.GET(f.get(wallet, initial.id, outsider))).status, 404);
  const paying = { action: "checkout", wallet, job: initial.id };
  assert.equal((await f.routes.POST(f.post(paying, outsider))).status, 404);

  const pin = await f.worker.claim(wallet);
  assert.equal(pin?.action, "pin");
  assert.equal(await f.jobs.claim(wallet), null);
  assert.equal(await f.worker.finish(wallet, pin!, target), true);
  const challenge = await f.routes.POST(f.post(paying, winner));
  assert.equal(challenge.status, 402);
  const { resource, accepts: [accepted] } = decodePayment(challenge.headers.get("payment-required")!) as {
    resource: Payload["resource"]; accepts: [Payload["accepted"]];
  };
  assert.equal(accepted.network, "eip155:8453");
  assert.equal(accepted.amount, "50000");
  const authorization = { from: payer, to: accepted.payTo, value: accepted.amount,
    validAfter: String(f.now() / 1000 - 5), validBefore: String(f.now() / 1000 + 50),
    nonce: `0x${"ab".repeat(32)}` as const };
  const badPayment: Payload = { x402Version: 2, resource, accepted, payload: { authorization, signature: "0x11" } };
  assert.equal((await f.routes.POST(f.post(paying, winner, { "payment-signature": encodeHeader(badPayment) }))).status, 402);
  assert.equal(await f.worker.claim(wallet), null);
  const signature = mockSignature(authorization);
  const goodPayment = { ...badPayment, payload: { authorization, signature } };
  assert.equal((await f.routes.POST(f.post(paying, winner, { "payment-signature": encodeHeader(goodPayment) }))).status, 202);
  assert.equal((await f.routes.POST(f.post(paying, winner, { "payment-signature": encodeHeader(goodPayment) }))).status, 202);
  const queued = await (await f.routes.GET(f.get(wallet, initial.id, winner))).json();
  assert.equal(queued.payer, payer);
  assert.notEqual(queued.wallet, queued.payer);
  assert.equal(queued.phase, "queued");
  assert.deepEqual(queued.target, target);
  const publicData = await (await f.routes.GET(f.get(wallet))).json();
  assert.equal(publicData.result.through, opening.block);
  for (const property of ["payer", "requester", "payment", "job", "lease", "idempotency"]) assert.equal(Object.hasOwn(publicData, property), false);
  const disabled = createRefreshRoute({ jobs: f.jobs, origin, checkout: null });
  assert.equal((await disabled.POST(f.post(paying, winner))).status, 503);
});

test("expired worker leases and partial runs keep the previous public state until a complete empty refresh", async t => {
  const f = fixture(t);
  assert.equal(await f.jobs.seed(checkpoint), true);
  assert.equal(await f.jobs.seed({ ...checkpoint, header: target }), false);
  const cookie = await f.session();
  const job = await f.request(cookie);
  const pin = await f.worker.claim(wallet);
  assert.equal(await f.worker.finish(wallet, pin!, target), true);
  const payment = await f.routes.POST(f.post({ action: "checkout", wallet, job: job.id, mockPayer: payer }, cookie));
  assert.equal(payment.status, 202);
  const interrupted = await f.jobs.claim(wallet);
  assert.equal(interrupted?.action, "execute");
  assert.equal(await f.worker.claim(wallet), null);
  f.tick(100_001);

  const restarted = localRefreshStore(f.db, f.now);
  t.after(() => restarted.close());
  const recovering = createRefreshJobs(restarted);
  assert.deepEqual(await recovering.due(), [wallet]);
  const resume = await recovering.claim(wallet);
  assert.equal(resume?.job.id, job.id);
  assert.equal(await f.jobs.finish(wallet, interrupted!, { kind: "complete", checkpoint: { ...checkpoint, header: target }, totals: emptyTotals }), false);
  assert.equal(await recovering.finish(wallet, resume!, { kind: "retry", reason: "incomplete", through: 175 }), true);
  const partial = await (await f.routes.GET(f.get(wallet, job.id, cookie))).json();
  assert.equal(partial.verifiedThrough, 175);
  assert.equal(partial.phase, "queued");
  assert.equal((await f.jobs.public(wallet))?.result?.through, 100);
  f.tick(3_000);
  const final = await recovering.claim(wallet);
  assert.equal(final?.action, "execute");
  assert.equal(final?.job.verifiedThrough, 175);
  assert.equal(await recovering.finish(wallet, final!, { kind: "complete",
    checkpoint: { ...checkpoint, header: target }, totals: emptyTotals }), true);
  const result = (await (await f.routes.GET(f.get(wallet))).json()).result;
  assert.equal(result.through, 220);
  assert.equal(result.from, 101);
  assert.equal(result.refreshedAt, f.now());
  assert.deepEqual(result.totals, emptyTotals);
  assert.equal(result.positions[0].knownBasisRaw, "17/3");
  assert.equal(result.positions[0].unknownBasisQuantityRaw, "6");
  assert.equal((await f.request(cookie)).id, job.id);
  assert.equal((await (await f.routes.GET(f.get(wallet, job.id, cookie))).json()).phase, "complete");

  const second = await (await f.routes.POST(f.post({ action: "request", wallet }, cookie,
    { "idempotency-key": "refresh-key-two" }))).json() as PublicJob;
  const next = { block: 340, hash: "0x" + "cc".repeat(32) };
  await recovering.finish(wallet, (await recovering.claim(wallet))!, next);
  await f.routes.POST(f.post({ action: "checkout", wallet, job: second.id, mockPayer: payer }, cookie));
  const totals = { buys: 1, sells: 2, pricedSales: 1, volumeRaw: "6000000", realizedRaw: "7/3" };
  await recovering.finish(wallet, (await recovering.claim(wallet))!,
    { kind: "complete", checkpoint: { ...checkpoint, header: next }, totals });
  const published = (await recovering.public(wallet))?.result;
  assert.equal(published?.from, 101);
  assert.deepEqual(published?.totals, totals);
});

test("checkpoint and quote boundaries reject a wrong worker result and preserve prior publication", async t => {
  const f = fixture(t);
  await f.jobs.seed(checkpoint);
  const cookie = await f.session();
  const job = await f.request(cookie);
  const pin = await f.worker.claim(wallet);
  await assert.rejects(f.worker.finish(wallet, pin!, { ...target, block: 221 }), /Invalid pinned target/);
  await f.worker.finish(wallet, pin!, target);
  await f.routes.POST(f.post({ action: "checkout", wallet, job: job.id, mockPayer: payer }, cookie));
  const execute = await f.worker.claim(wallet);
  const different: Header = { block: target.block, hash: opening.hash };
  await assert.rejects(f.worker.finish(wallet, execute!, { kind: "complete",
    checkpoint: { ...checkpoint, header: different }, totals: emptyTotals }), /Invalid checkpoint transition/);
  await f.worker.finish(wallet, execute!, { kind: "failed", through: 100, reason: "canonical" });
  const state = await f.jobs.public(wallet);
  assert.equal(state?.eligible, false);
  assert.equal(state?.quarantined, true);
  assert.equal(state?.result, null);
  assert.equal((await f.routes.POST(f.post({ action: "request", wallet }, cookie))).status, 404);
});

test("definitively rejected mock settlement releases the target without scheduling execution", async t => {
  const f = fixture(t, true);
  await f.jobs.seed(checkpoint);
  const cookie = await f.session();
  const job = await f.request(cookie);
  const pin = await f.worker.claim(wallet);
  await f.worker.finish(wallet, pin!, target);
  const response = await f.routes.POST(f.post({ action: "checkout", wallet, job: job.id, mockPayer: payer }, cookie));
  assert.equal(response.status, 402);
  assert.equal((await response.json()).error.code, "payment-rejected");
  const rejected = (await (await f.routes.GET(f.get(wallet, job.id, cookie))).json());
  assert.equal(rejected.phase, "failed");
  assert.equal(rejected.payer, null);
  assert.equal(await f.worker.claim(wallet), null);
  assert.equal((await f.jobs.public(wallet))?.result?.through, opening.block);
  const again = await f.routes.POST(f.post({ action: "request", wallet }, cookie, { "idempotency-key": "refresh-key-two" }));
  assert.equal(again.status, 202);
  assert.notEqual((await again.json()).id, job.id);
});

test("checkout rejects oversized requests and releases a stalled body reader", async t => {
  const f = fixture(t);
  assert.equal((await f.routes.POST(f.post({ action: "request", wallet }, "", { "content-length": "1025" }))).status, 413);
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode("{")); },
    cancel() { cancelled = true; },
  });
  const stalled = new Request(origin + path, { method: "POST", headers: {
    host: new URL(origin).host, origin, "content-type": "application/json", "idempotency-key": "request-stalled",
  }, body, duplex: "half" } as RequestInit & { duplex: "half" });
  const response = await f.routes.POST(stalled);
  assert.equal(response.status, 408);
  assert.equal(cancelled, true);
  assert.equal((await f.routes.POST(f.post({ action: "request", wallet }))).status, 428);
});
