import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { encodeAbiParameters, encodeEventTopics, parseAbi, type Address, type Hex } from "viem";
import { createCdpFacilitator } from "../lib/payments/cdp";
import { mockSignature } from "../lib/payments/mock";
import { decodePayment, encodeHeader, usdc, type Confirmation, type FacilitatorRequest, type Payload } from "../lib/payments/protocol";
import { createRefundEvidenceReader } from "../lib/payments/receipt";
import { mockRecipient } from "../lib/payments/recipient";
import { createRefreshJobs, hourTrialSpan } from "../lib/wallet-refresh/jobs";
import { localRefreshStore } from "../lib/wallet-refresh/local-store";
import type { PublicJob } from "../lib/wallet-refresh/model";
import { createRefreshRoute } from "../lib/wallet-refresh/route";
import { createRefreshSettlement, pilotCandidate } from "../lib/wallet-refresh/settlement";
import historical from "./fixtures/wallet-refresh-paid-history.json";

const origin = "https://staging.agentrail.invalid";
const path = "/api/v1/wallet-refresh";
const wallet = historical.checkpoint.wallet;
const payer = `0x${"33".repeat(20)}` as Address;
const paidHash = `0x${"51".repeat(32)}` as Hex;
const refundHash = `0x${"67".repeat(32)}` as Hex;
const blockHash = `0x${"ab".repeat(32)}` as Hex;
const otherHash = `0x${"66".repeat(32)}` as Hex;
const nonce = `0x${"11".repeat(32)}` as Hex;

function cdpSecret() {
  const seed = Buffer.alloc(32, 1);
  const key = createPrivateKey({ type: "pkcs8", format: "der", key: Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"), seed,
  ]) });
  const publicKey = createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32);
  return Buffer.concat([seed, publicKey]).toString("base64");
}

function harness(t: TestContext, outcome: "submitted" | "unknown" | "rejected" = "submitted", maxBlocks?: number) {
  const folder = mkdtempSync(join(tmpdir(), "agentrail-4b-"));
  let now = 1_800_000_000_000;
  let verifies = 0, settles = 0;
  let first: Hex | null = null, second: Hex | null = null;
  let unusedA = false, unusedB = false, refundReady = false;
  const db = join(folder, "web.sqlite");
  const sessions: ReturnType<typeof localRefreshStore>[] = [];
  t.after(() => { for (const store of sessions) store.close(); rmSync(folder, { recursive: true, force: true }); });
  const facilitator = createCdpFacilitator("offline-cdp-key", cdpSecret(), async (url, request) => {
    assert.match(String(url), /^https:\/\/api\.cdp\.coinbase\.com\/platform\/v2\/x402\/(verify|settle)$/);
    assert.match(new Headers(request?.headers).get("Authorization") ?? "", /^Bearer /);
    const { paymentPayload, paymentRequirements } = JSON.parse(String(request?.body)) as FacilitatorRequest;
    assert.equal(paymentRequirements.amount, pilotCandidate);
    const valid = paymentPayload.payload.signature === mockSignature(paymentPayload.payload.authorization);
    if (String(url).endsWith("/verify")) {
      verifies++;
      return valid ? Response.json({ isValid: true, payer }) :
        Response.json({ isValid: false, invalidReason: "invalid_exact_evm_payload_signature" });
    }
    settles++;
    assert(valid);
    const shared = { payer, network: "eip155:8453", amount: pilotCandidate };
    if (outcome === "unknown") throw new Error("Simulated lost CDP reply");
    if (outcome === "rejected") return Response.json({ ...shared, success: false, transaction: "",
      errorReason: "insufficient_funds" }, { status: 400 });
    return Response.json({ ...shared, success: false, transaction: paidHash, errorReason: "settlement_pending" }, { status: 500 });
  });

  function restart() {
    const store = localRefreshStore(db, () => now);
    sessions.push(store);
    const jobs = createRefreshJobs(store, maxBlocks);
    const reader = (i: number) => ({
      async payment({ transaction, payer: from, requirements }: Confirmation) {
        assert.equal(from, payer);
        assert.equal(requirements.amount, pilotCandidate);
        const evidence = i === 0 ? first : second;
        return evidence && transaction === paidHash ? { status: "confirmed" as const, blockHash: evidence } :
          { status: "pending" as const };
      },
      async unused() { return (i === 0 ? unusedA : unusedB) ? blockHash : null; },
      async refund(input: import("../lib/payments/receipt").RefundTransfer) {
        assert.equal(input.to, payer);
        assert.equal(input.amount, pilotCandidate);
        assert.notEqual(input.from, payer);
        return refundReady && input.transaction === refundHash ? { status: "confirmed" as const, blockHash } : { status: "pending" as const };
      },
    });
    const payments = createRefreshSettlement({ store, jobs, mode: "cdp", amount: pilotCandidate, origin,
      readers: [reader(0), reader(1)], facilitator, recipient: mockRecipient });
    const route = createRefreshRoute({ jobs, origin, checkout: payments });
    return { jobs, route, payments };
  }
  return {
    ...restart(), restart, advance(ms: number) { now += ms; }, now: () => now,
    finalized(a: Hex | null, b: Hex | null) { first = a; second = b; },
    unused(a: boolean, b: boolean) { unusedA = a; unusedB = b; },
    refundReady() { refundReady = true; }, counts: () => ({ verifies, settles }),
  };
}

const post = (body: object, cookie = "", extra: HeadersInit = {}) => new Request(origin + path, {
  method: "POST", headers: { host: new URL(origin).host, origin, cookie,
    "content-type": "application/json", "idempotency-key": "phase4b-request-1", ...extra }, body: JSON.stringify(body),
});
const get = (cookie = "", id?: string) => new Request(origin + path + "?" +
  new URLSearchParams({ wallet, ...(id && { job: id }) }), { headers: { host: new URL(origin).host, cookie } });

async function quote(f: ReturnType<typeof harness>, key = "phase4b-request-1", previousCookie?: string,
  target = historical.target) {
  await f.jobs.seed(historical.checkpoint);
  let cookie = previousCookie;
  if (!cookie) {
    const session = await f.route.POST(post({ action: "request", wallet }));
    assert.equal(session.status, 428);
    assert.match(session.headers.get("set-cookie")!, /^__Host-.*HttpOnly; SameSite=Strict; Path=\/; Max-Age=604800; Secure$/);
    cookie = session.headers.get("set-cookie")!.split(";")[0];
  }
  const request = await f.route.POST(post({ action: "request", wallet }, cookie, { "idempotency-key": key }));
  assert.equal(request.status, 202);
  const job: PublicJob = await request.json();
  const pin = await f.jobs.claim(wallet);
  assert(pin && pin.action === "pin");
  assert.equal(await f.jobs.finish(wallet, pin, target), true);
  const checkout = { action: "checkout", wallet, job: job.id };
  const response = await f.route.POST(post(checkout, cookie));
  assert.equal(response.status, 402);
  const { accepts: [accepted], resource } = decodePayment(response.headers.get("payment-required")!) as {
    accepts: [Payload["accepted"]]; resource: Payload["resource"];
  };
  assert.equal(accepted.amount, pilotCandidate);
  assert.equal(accepted.asset, usdc);
  assert.equal(accepted.network, "eip155:8453");
  assert.equal(new URL(resource.url).searchParams.get("job"), job.id);
  const seconds = Math.floor(f.now() / 1_000);
  const authorization = { from: payer, to: accepted.payTo, value: accepted.amount,
    nonce, validAfter: String(seconds - 5), validBefore: String(seconds + 50) };
  const payment: Payload = { x402Version: 2, resource, accepted,
    payload: { authorization, signature: mockSignature(authorization) } };
  const send = (data = payment) => post(checkout, cookie, { "Payment-Signature": encodeHeader(data) });
  return { cookie, job, checkout, send, payment };
}

test("offline historical BUY/SELL is published only after mock CDP and two matching canonical readers", async t => {
  const f = harness(t);
  const { cookie, job, checkout, send, payment } = await quote(f);
  assert.equal((await f.route.POST(post({ ...checkout, mockPayer: payer }, cookie))).status, 400);
  assert.equal((await f.route.POST(post(checkout, "", { "Payment-Signature": encodeHeader(payment) }))).status, 404);
  assert.equal((await f.route.POST(send({ ...payment, resource: { ...payment.resource, url: origin + "/other" } }))).status, 400);
  assert.equal((await f.route.POST(send({ ...payment, payload: { ...payment.payload,
    authorization: { ...payment.payload.authorization, value: "1" } } }))).status, 400);
  assert.equal((await f.route.POST(send({ ...payment, payload: { ...payment.payload, signature: "0x11" } }))).status, 402);
  assert.equal(f.counts().settles, 0);
  const attempted = await f.route.POST(send());
  assert.equal(attempted.status, 503);
  assert.equal((await attempted.json()).error.code, "settlement-pending");
  assert.equal(await f.jobs.claim(wallet), null);

  // The browser performs no further checkout calls. A second process recovers.
  f.advance(16_000);
  const recovered = f.restart();
  assert.deepEqual(await recovered.jobs.due(), [wallet]);
  assert.equal(await recovered.jobs.claimSettlement(wallet), true);
  assert.equal(await recovered.jobs.claimSettlement(wallet), false);
  f.finalized(blockHash, otherHash);
  assert.equal(await recovered.payments.reconcile(wallet), "pending");
  assert.equal(await recovered.jobs.claim(wallet), null);
  f.finalized(blockHash, blockHash);
  assert.equal(await recovered.payments.reconcile(wallet), "confirmed");
  assert.equal(f.counts().settles, 1);

  const run = await recovered.jobs.claim(wallet);
  assert(run && run.action === "execute");
  assert.equal(await recovered.jobs.finish(wallet, run, { kind: "complete",
    checkpoint: { ...historical.checkpoint, header: historical.target }, totals: historical.totals }), true);
  assert.equal((await recovered.route.GET(get("", job.id))).status, 404);
  const privateStatus = await (await recovered.route.GET(get(cookie, "latest"))).json();
  assert.equal(privateStatus.phase, "complete");
  assert.equal(privateStatus.payer, payer);
  const publicResult = await (await recovered.route.GET(get())).json();
  assert.equal(publicResult.result.through, historical.target.block);
  assert.equal(publicResult.result.from, historical.checkpoint.header.block + 1);
  assert.deepEqual(publicResult.result.totals, historical.totals);
  assert.equal(JSON.stringify(publicResult).includes(payer), false);
});

test("lost CDP response is never resubmitted and a failed paid job gets one full refund", async t => {
  const f = harness(t, "unknown");
  const { cookie, job, send } = await quote(f);
  for (let i = 0; i < 2; i++) {
    const response = await f.route.POST(send());
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, "settlement-uncertain");
  }
  assert.equal(f.counts().settles, 1);
  const recovered = f.restart();
  f.finalized(blockHash, null);
  assert.equal(await recovered.payments.reconcile(wallet, job.id, paidHash), "pending");
  f.finalized(blockHash, blockHash);
  assert.equal(await recovered.payments.reconcile(wallet, job.id, paidHash), "confirmed");
  const run = await recovered.jobs.claim(wallet);
  assert(run);
  assert.equal(await recovered.jobs.finish(wallet, run, { kind: "failed",
    through: historical.target.block - 1, reason: "incomplete" }), true);
  assert.equal((await recovered.jobs.public(wallet))?.result?.through, historical.checkpoint.header.block);
  assert.deepEqual(await recovered.jobs.refundWallets(), [wallet]);
  f.advance(25 * 60 * 60 * 1_000);
  const restarted = f.restart();
  assert.deepEqual(await restarted.jobs.refundWallets(), [wallet]);
  const outcomes = await Promise.all([
    restarted.payments.refund(wallet, job.id, "reserve", refundHash),
    recovered.payments.refund(wallet, job.id, "reserve", refundHash),
  ]);
  assert.deepEqual(outcomes, ["reserved", "reserved"]);
  assert.equal(await recovered.payments.refund(wallet, job.id, "reserve", otherHash), "mismatch");
  assert.equal(await restarted.payments.refund(wallet, job.id, "confirm", refundHash), "pending");
  f.refundReady();
  assert.equal(await restarted.payments.refund(wallet, job.id, "confirm", refundHash), "refunded");
  assert.equal(await restarted.payments.refund(wallet, job.id, "confirm", refundHash), "refunded");
  assert.deepEqual(await restarted.jobs.refundWallets(), []);
  assert.equal((await (await restarted.route.GET(get(cookie, job.id))).json()).refund, "refunded");
});

test("expired quotes refuse charges and a rejected CDP attempt waits for two unused proofs", async t => {
  const expired = harness(t);
  const q = await quote(expired);
  expired.advance(301_000);
  assert.equal((await expired.route.POST(q.send())).status, 409);
  assert.deepEqual(expired.counts(), { verifies: 0, settles: 0 });

  const f = harness(t, "rejected");
  const current = await quote(f);
  assert.equal((await f.route.POST(current.send())).status, 402);
  f.advance(61_000);
  f.unused(true, false);
  assert.equal(await f.payments.reconcile(wallet), "pending");
  assert.equal(await f.jobs.claim(wallet), null);
  f.unused(true, true);
  assert.equal(await f.payments.reconcile(wallet), "closed");
  assert.deepEqual(await f.jobs.refundWallets(), []);
  assert.equal((await (await f.route.GET(get(current.cookie, current.job.id))).json()).failure, "payment-unused");
});

test("a late confirmed charge cannot run analysis and the same payer nonce cannot fund another job", async t => {
  const f = harness(t);
  const initial = await quote(f);
  assert.equal((await f.route.POST(initial.send())).status, 503);
  f.advance(30 * 60_000 + 1);
  const held = await (await f.route.GET(get(initial.cookie, initial.job.id))).json();
  assert.equal(held.phase, "paying");
  f.finalized(blockHash, blockHash);
  assert.equal(await f.payments.reconcile(wallet), "confirmed");
  assert.equal(await f.jobs.claim(wallet), null);
  const due = await (await f.route.GET(get(initial.cookie, initial.job.id))).json();
  assert.equal(due.failure, "settlement-delayed");
  assert.equal(due.refund, "due");
  const next = await quote(f, "phase4b-request-2", initial.cookie);
  assert.notEqual(next.job.id, initial.job.id);
  assert.notEqual(next.payment.accepted.payTo, initial.payment.accepted.payTo);
  const replay = await f.route.POST(next.send());
  assert.equal(replay.status, 409);
  assert.equal((await replay.json()).error.code, "authorization-claimed");
  assert.equal(f.counts().settles, 1);
});

test("a resumed hour-trial capacity failure leaves only private progress and a full refund obligation", async t => {
  const f = harness(t, "submitted", hourTrialSpan);
  const opening = historical.checkpoint.header.block;
  const target = { block: opening + hourTrialSpan, hash: historical.target.hash };
  const session = await quote(f, undefined, undefined, target);
  f.finalized(blockHash, blockHash);
  assert.equal((await f.route.POST(session.send())).status, 202);
  assert.equal((await f.route.POST(session.send())).status, 202);
  assert.equal(f.counts().settles, 1);
  const first = await f.jobs.claim(wallet);
  assert(first && first.action === "execute");
  await assert.rejects(f.jobs.finish(wallet, first, { kind: "progress", through: target.block }));
  assert(await f.jobs.finish(wallet, first, { kind: "progress", through: opening + 9_000 }));
  assert.equal((await f.jobs.public(wallet))?.result?.through, opening);

  const restarted = f.restart();
  const interrupted = await restarted.jobs.claim(wallet);
  assert(interrupted && interrupted.job.verifiedThrough === opening + 9_000);
  f.advance(100_001);
  const recovered = f.restart();
  const afterCrash = await recovered.jobs.claim(wallet);
  assert(afterCrash && afterCrash.job.verifiedThrough === interrupted.job.verifiedThrough);
  assert.equal(await restarted.jobs.finish(wallet, interrupted, { kind: "progress", through: opening + 9_001 }), false);
  assert(await recovered.jobs.finish(wallet, afterCrash, { kind: "failed", through: opening + 9_000, reason: "budget" }));
  assert.equal((await recovered.jobs.public(wallet))?.result?.through, opening);
  const status = await (await recovered.route.GET(get(session.cookie, session.job.id))).json();
  assert.equal(status.phase, "failed");
  assert.equal(status.verifiedThrough, opening + 9_000);
  assert.equal(status.refund, "due");
  assert.equal(await recovered.payments.refund(wallet, session.job.id, "reserve", refundHash), "reserved");
  f.refundReady();
  assert.equal(await recovered.payments.refund(wallet, session.job.id, "confirm", refundHash), "refunded");
  assert.equal((await recovered.jobs.public(wallet))?.result?.through, opening);
});

test("refund receipt must be finalized Base USDC from the charged recipient to the exact payer", async () => {
  const sender = mockRecipient("01".repeat(16));
  const abi = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
  const [eventTopic, fromTopic, toTopic] = encodeEventTopics({ abi, eventName: "Transfer", args: { from: sender, to: payer } });
  assert(eventTopic && typeof fromTopic === "string" && typeof toTopic === "string");
  let finalized = BigInt(100);
  const data = encodeAbiParameters([{ type: "uint256" }], [BigInt(pilotCandidate)]);
  const reader = createRefundEvidenceReader(() => ({
    async getChainId() { return 8453; },
    async getBlock(input) { return { number: "blockTag" in input ? finalized : input.blockNumber, hash: blockHash, timestamp: BigInt(1) }; },
    async getTransactionReceipt() {
      return { status: "success", transactionHash: refundHash, blockHash, blockNumber: BigInt(100),
        logs: [{ address: usdc, topics: [eventTopic, fromTopic, toTopic], data, logIndex: 0, blockNumber: BigInt(100),
          transactionHash: refundHash, blockHash, removed: false }] };
    },
  }));
  const input = { transaction: refundHash, from: sender, to: payer, amount: pilotCandidate };
  assert.deepEqual(await reader(input), { status: "confirmed", blockHash });
  assert.equal((await reader({ ...input, amount: "1" })).status, "failed");
  assert.equal((await reader({ ...input, to: sender })).status, "failed");
  finalized = BigInt(99);
  assert.equal((await reader(input)).status, "pending");
});
