import assert from "node:assert/strict";
import { generateKeyPairSync, verify as verifySignature } from "node:crypto";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, parseAbi, type Hex } from "viem";
import { createCdpFacilitator } from "../lib/payments/cdp";
import { createPaymentGate } from "../lib/payments/gate";
import { createMockFacilitator, mockSignature } from "../lib/payments/mock";
import { decodePayment, encodeHeader, network, prices, usdc,
  type Authorization, type Confirmation, type Facilitator, type FacilitatorRequest, type Payload } from "../lib/payments/protocol";
import { mockRecipient } from "../lib/payments/recipient";
import { createReceiptConfirmer } from "../lib/payments/receipt";
import { createPaymentRecovery, createUnusedAuthorizationReader } from "../lib/payments/recovery";
import { resolvePaymentGate } from "../lib/payments/runtime";
import { lookupAuditedPerformance } from "../lib/performance/audit";
import { proofReportGenerate, proofSampleWallet } from "../lib/proof-reports/contract";
import { createProofReportHandler, createProofVerificationHandler, exportProofReport } from "../lib/proof-reports/http";
import { generateProofReport } from "../lib/proof-reports/report";
import { createSharedProofReportStore } from "../lib/proof-reports/store";
import { createReconciliationHandler } from "../lib/reconciliation/api";
import { reconciliationPath } from "../lib/reconciliation/contract";
import { createMemoryStore, type AtomicStore } from "../lib/storage/atomic";
import { replayClient } from "./fixtures/phase7-replay";

const milliseconds = Date.parse("2026-11-21T00:00:00Z");
const now = milliseconds / 1000;
const payer = proofSampleWallet;
const payTo = "0x000000000000000000000000000000000000dEaD";
const origin = "http://localhost:3000";
const tx = ("0x" + "a".repeat(64)) as Hex;
const audit = { source: "audit", wallet: payer };
const idempotencyKey = "mock-pilot-54c3de3f";
const sample = generateProofReport({ ...lookupAuditedPerformance(payer)!, generatedAt: new Date(milliseconds).toISOString() });

function proofRequest(options: { header?: string; key?: string | null; query?: object } = {}) {
  return new Request(origin + proofReportGenerate, {
    method: "POST", body: JSON.stringify(options.query ?? audit),
    headers: {
      "Content-Type": "application/json",
      ...(options.key !== null ? { "Idempotency-Key": options.key ?? idempotencyKey } : {}),
      ...(options.header ? { "PAYMENT-SIGNATURE": options.header } : {}),
    },
  });
}

function readHeader(response: Response, name: string) {
  const data = response.headers.get(name);
  assert(data, `missing ${name}`);
  return decodePayment(data);
}

function signOffer(response: Response, patch: Partial<Authorization> = {}) {
  assert.equal(response.status, 402);
  const quote = readHeader(response, "PAYMENT-REQUIRED") as { x402Version: 2; resource: Payload["resource"]; accepts: Payload["accepted"][] };
  assert.equal(quote.x402Version, 2);
  assert.equal(quote.accepts.length, 1);
  const [terms] = quote.accepts;
  assert.equal(terms.scheme, "exact");
  assert.equal(terms.network, network);
  assert.equal(terms.asset, usdc);
  const authorization: Authorization = { from: payer, to: terms.payTo, value: terms.amount, nonce: ("0x" + terms.extra.quoteId.repeat(2)) as Hex,
    validAfter: String(now - 1), validBefore: String(now + terms.maxTimeoutSeconds), ...patch };
  return { x402Version: 2, resource: quote.resource, accepted: terms, payload: { authorization, signature: mockSignature(authorization) } } as const;
}

function setup(overrides: { backend?: AtomicStore; facilitator?: Facilitator; confirm?: (payment: Confirmation) => Promise<"confirmed" | "pending" | "failed"> } = {}) {
  let clock = milliseconds;
  const backend = overrides.backend ?? createMemoryStore(() => clock);
  const mock = createMockFacilitator();
  const counts = { verifies: 0, settlements: 0, confirms: 0, work: 0 };
  const store = createSharedProofReportStore(backend);
  const gate = createPaymentGate({ mode: "mock", origin, backend, prices, recipient: mockRecipient,
    facilitator: {
      verify(input) { counts.verifies++; return (overrides.facilitator ?? mock).verify(input); },
      settle(input) { counts.settlements++; return (overrides.facilitator ?? mock).settle(input); },
    },
    async confirm(payment) { counts.confirms++; return overrides.confirm ? overrides.confirm(payment) : "confirmed"; },
  });
  const handler = () => createProofReportHandler({ backend, store, payment: gate, explicit: true, async generate() {
    counts.work++;
    return { status: "ready", envelope: sample };
  } });
  return { backend, store, gate, handler, counts, advance: (ms: number) => { clock += ms; } };
}

test("a proof is staged privately until independent confirmation and paid retries replay one delivery", async () => {
  let confirmed = false;
  const { handler, store, counts } = setup({ async confirm() { return confirmed ? "confirmed" : "pending"; } });
  const a = handler();
  const b = handler();
  const offer = await a(proofRequest());
  const payment = signOffer(offer);
  assert.equal(offer.headers.get("Agentrail-Payment-Mode"), "mock");
  assert.equal(payment.accepted.amount, "50000");
  assert.equal(payment.resource.url, origin + proofReportGenerate);
  assert.equal(counts.work, 0);
  assert.deepEqual(signOffer(await b(proofRequest())), payment);
  const header = encodeHeader(payment);
  const waiting = await a(proofRequest({ header }));
  assert.equal(waiting.status, 503);
  assert.equal((await waiting.json()).error.code, "settlement-pending");
  assert.equal((readHeader(waiting, "PAYMENT-RESPONSE") as { success: boolean }).success, false);
  assert.equal((await exportProofReport(sample.contentHash, store)).status, 404);
  assert.equal((await b(proofRequest())).status, 409);

  confirmed = true;
  const paid = await b(proofRequest({ header }));
  assert.equal(paid.status, 201);
  const receipt = readHeader(paid, "PAYMENT-RESPONSE") as { success: boolean; transaction: string };
  assert.equal(receipt.success, true);
  assert.match(receipt.transaction, /^0x[0-9a-f]{64}$/);
  const result = await paid.json();
  assert.deepEqual(result.envelope, sample);
  const replay = await a(proofRequest({ header }));
  assert.deepEqual(await replay.json(), result);
  assert.deepEqual(readHeader(replay, "PAYMENT-RESPONSE"), receipt);
  assert.deepEqual(counts, { verifies: 1, work: 1, settlements: 1, confirms: 2 });

  assert.equal((await exportProofReport(sample.contentHash, store)).status, 200);
  const verified = await createProofVerificationHandler()(new Request(origin, { method: "POST",
    body: JSON.stringify({ envelope: sample, expectedHash: sample.contentHash }),
    headers: { "content-type": "application/json" },
  }));
  assert.equal(verified.status, 200);
  const raw = await store.get(sample.contentHash);
  assert.deepEqual(raw, sample);
});

test("expiring, malformed, wrong-terms, and rejected authorizations cannot start work", async () => {
  const { handler, counts, advance } = setup();
  const route = handler();
  const malformed = await route(proofRequest({ header: "not base64" }));
  assert.equal(malformed.status, 400);
  const offer = await route(proofRequest());
  const valid = signOffer(offer);
  const wrongTerms = [
    { ...valid, accepted: { ...valid.accepted, amount: "20000" } },
    { ...valid, accepted: { ...valid.accepted, network: "eip155:84532" } },
    { ...valid, resource: { ...valid.resource, url: origin + reconciliationPath } },
    { ...valid, accepted: { ...valid.accepted, asset: payer } },
    signOffer(offer, { to: "0x0000000000000000000000000000000000000042" }),
    signOffer(offer, { validBefore: String(now + 600) }),
  ];
  for (const payment of wrongTerms) assert.equal((await route(proofRequest({ header: encodeHeader(payment) }))).status, 400);
  assert.equal((await route(proofRequest({ header: encodeHeader(valid), query: { ...audit, includeIdentity: true } }))).status, 400);
  assert.equal((await route(proofRequest({ query: { ...audit, includeIdentity: true } }))).status, 409);
  for (const authorization of [signOffer(offer, { validBefore: String(now - 1), validAfter: String(now - 10) }),
    signOffer(offer, { validAfter: String(now + 5) })]) {
    assert.equal((await route(proofRequest({ header: encodeHeader(authorization) }))).status, 402);
  }
  assert.equal(counts.verifies, 0);
  const invalidSignature = { ...valid, payload: { ...valid.payload, signature: "0x1122" } };
  const denied = await route(proofRequest({ header: encodeHeader(invalidSignature) }));
  assert.equal(denied.status, 402);
  assert(denied.headers.has("PAYMENT-REQUIRED"));
  assert.equal(counts.verifies, 1);
  advance(120_001);
  assert.equal((await route(proofRequest({ header: encodeHeader(valid) }))).status, 400);
  assert.equal(counts.work, 0);
  assert.equal(counts.settlements, 0);
});

test("operation leases and durable submission fencing prevent concurrent settlement", async () => {
  let signal!: () => void;
  let resume!: () => void;
  const started = new Promise<void>(resolve => { signal = resolve; });
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  const { handler, counts } = setup({
    facilitator: {
      async verify() { return true; },
      async settle() { signal(); await blocked; return { status: "submitted", transaction: tx }; },
    },
  });
  const a = handler();
  const b = handler();
  const payment = signOffer(await a(proofRequest({ key: null })));
  const header = encodeHeader(payment);
  const run = a(proofRequest({ header, key: null }));
  await started;
  try {
    const duplicate = await b(proofRequest({ header, key: null }));
    assert.equal(duplicate.status, 429);
    assert.equal(duplicate.headers.get("PAYMENT-RESPONSE"), null);
  } finally { resume(); }
  assert.equal((await run).status, 201);
  const changed = { ...payment, payload: { ...payment.payload, signature: "0x1122" } };
  assert.equal((await b(proofRequest({ header: encodeHeader(changed), key: null }))).status, 409);
  assert.equal(counts.settlements, 1);
  assert.equal(counts.work, 1);
});

test("verify failures can retry, settlement rejection is terminal, and unknown broadcasts never resubmit", async () => {
  for (const scenario of ["verify-timeout", "settle-rejected", "settle-uncertain", "receipt-mismatch"] as const) {
    let timeout = scenario === "verify-timeout";
    const { handler, counts, store, advance } = setup({
      facilitator: {
        async verify() { if (timeout) { timeout = false; throw new Error("secret verify failure"); } return true; },
        async settle() {
          if (scenario === "settle-rejected") return { status: "rejected" };
          if (scenario === "settle-uncertain") throw new Error("secret settle failure");
          return { status: "submitted", transaction: tx };
        },
      },
      async confirm() { return scenario === "receipt-mismatch" ? "failed" : "confirmed"; },
    });
    const request = handler();
    const header = encodeHeader(signOffer(await request(proofRequest())));
    const first = await request(proofRequest({ header }));
    assert.equal(first.status, scenario === "settle-rejected" ? 402 : 503);
    assert.doesNotMatch(await first.text(), /secret|contentHash/);
    assert.equal(await store.get(sample.contentHash), null);
    if (scenario !== "verify-timeout") advance(120_001);
    const retry = await handler()(proofRequest({ header }));
    assert.equal(retry.status, scenario === "settle-rejected" ? 402 : scenario === "verify-timeout" ? 201 : 503);
    assert.equal(counts.settlements, 1);
    assert.equal(counts.work, 1);
  }
});

test("reconciliation meters a single page, and refuses invalid or changed queries before RPC", async () => {
  const { gate, backend, counts } = setup();
  const { client } = replayClient();
  let upstream = 0;
  const request = createReconciliationHandler(() => { upstream++; return client; }, { payment: gate, backend });
  const query = `wallet=${payer}&from=59089802&to=59089802`;
  const url = origin + reconciliationPath + "?" + query;
  assert.equal((await request(new Request(origin + reconciliationPath))).status, 400);
  const offer = await request(new Request(url));
  assert.equal(upstream, 0);
  const payment = signOffer(offer);
  assert.equal(payment.accepted.amount, "20000");
  assert(offer.headers.get("Access-Control-Expose-Headers")?.includes("PAYMENT-REQUIRED"));
  const headers = { "PAYMENT-SIGNATURE": encodeHeader(payment) };
  assert.equal((await request(new Request(url + "&asset=MSTRc", { headers }))).status, 400);
  const paid = await request(new Request(url, { headers }));
  assert.equal(paid.status, 200);
  assert.equal((await paid.json()).verifiedTrades.length, 1);
  assert.equal(counts.settlements, 1);
  assert.equal(upstream, 1);
});

test("CDP transport uses route-bound EdDSA JWTs and official verify and settle request shapes", async () => {
  const mock = setup();
  const payment = signOffer(await mock.handler()(proofRequest()));
  const body: FacilitatorRequest = { x402Version: 2, paymentPayload: payment, paymentRequirements: payment.accepted };
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const fixtureSecret = Buffer.concat([seed, pub]).toString("base64");
  const called: string[] = [];
  const cdp = createCdpFacilitator("local-test-key", fixtureSecret, async (input, init) => {
    const url = new URL(String(input));
    const method = url.pathname.split("/").at(-1);
    called.push(method!);
    assert.equal(url.origin, "https://api.cdp.coinbase.com");
    assert.equal(url.pathname, `/platform/v2/x402/${method}`);
    assert.equal(init?.redirect, "error");
    assert.deepEqual(JSON.parse(String(init?.body)), body);
    const token = new Headers(init?.headers).get("Authorization")!.slice(7).split(".");
    const segment = (index: number) => JSON.parse(Buffer.from(token[index], "base64url").toString());
    assert.equal(segment(0).alg, "EdDSA");
    assert.equal(segment(1).iss, "cdp");
    assert.deepEqual(segment(1).uris, [`POST ${url.host}${url.pathname}`]);
    assert(verifySignature(null, Buffer.from(token.slice(0, 2).join(".")), publicKey, Buffer.from(token[2], "base64url")));
    return method === "verify" ? Response.json({ isValid: true, payer }) :
      Response.json({ success: false, errorReason: "settlement_pending", network, transaction: tx, payer });
  });
  assert.equal(await cdp.verify(body), true);
  assert.deepEqual(await cdp.settle(body), { status: "submitted", transaction: tx });
  assert.deepEqual(called, ["verify", "settle"]);
  for (const [operation, response] of [
    ["verify", { isValid: true, invalidReason: "contradictory", payer }],
    ["verify", { isValid: true, payer: payTo }],
    ["settle", { success: true, errorReason: "contradictory", network, transaction: tx, payer }],
    ["settle", { success: true, network, transaction: tx, payer, amount: "20000" }],
  ] as const) {
    const conflicting = createCdpFacilitator("local-test-key", fixtureSecret, async () => Response.json(response));
    await assert.rejects(conflicting[operation](body));
  }
});

test("independent receipt verification checks finalized canonical native USDC transfer and the exact nonce", async () => {
  const mock = setup();
  const payment = signOffer(await mock.handler()(proofRequest()));
  const { nonce, validAfter, validBefore } = payment.payload.authorization;
  const expected: Confirmation = { transaction: tx, payer, requirements: payment.accepted, nonce, validAfter, validBefore };
  const abi = parseAbi(["event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
    "event Transfer(address indexed from, address indexed to, uint256 value)"]);
  const coordinates = { removed: false, blockHash: tx, transactionHash: tx, blockNumber: BigInt(42) };
  const used = { ...coordinates, address: usdc, logIndex: 4, data: "0x" as const,
    topics: encodeEventTopics({ abi, eventName: "AuthorizationUsed", args: { authorizer: payer, nonce } }) as [Hex, ...Hex[]] };
  const transfer = { ...coordinates, address: usdc, logIndex: 5, data: encodeAbiParameters([{ type: "uint256" }], [BigInt(50000)]),
    topics: encodeEventTopics({ abi, eventName: "Transfer", args: { from: payer, to: payment.accepted.payTo } }) as [Hex, ...Hex[]] };
  const block = { number: BigInt(42), hash: tx, timestamp: BigInt(now) };
  const create = (logs = [used, transfer], finalized = BigInt(42), canonical = tx, status = "success", chainId = 8453,
    finalizedHash = tx, timestamp = block.timestamp) =>
    createReceiptConfirmer(() => ({
      async getChainId() { return chainId; },
      async getTransactionReceipt() { return { transactionHash: tx, blockHash: tx, blockNumber: block.number, logs, status }; },
      async getBlock(input) { return "blockTag" in input ? { ...block, number: finalized, hash: finalizedHash } : { ...block, hash: canonical, timestamp }; },
    }));
  assert.equal(await create()(expected), "confirmed");
  assert.equal(await create([transfer])(expected), "failed");
  const unrelated = ("0x" + "c".repeat(64)) as Hex;
  const otherNonce = { ...used, topics: [used.topics[0], used.topics[1], unrelated] as [Hex, ...Hex[]] };
  assert.equal(await create([otherNonce, transfer])(expected), "failed");
  assert.equal(await create([used, { ...transfer, data: encodeAbiParameters([{ type: "uint256" }], [BigInt(20000)]) }])(expected), "failed");
  assert.equal(await create([used, { ...transfer, address: payer as typeof usdc }])(expected), "failed");
  assert.equal(await create([used, { ...transfer, logIndex: 6 }])(expected), "failed");
  assert.equal(await create([used, { ...transfer, removed: true }])(expected), "failed");
  assert.equal(await create([used, { ...transfer, blockNumber: BigInt(41) }])(expected), "failed");
  assert.equal(await create([used, { ...transfer, transactionHash: unrelated }])(expected), "failed");
  assert.equal(await create([used, transfer], BigInt(41))(expected), "pending");
  assert.equal(await create([used, transfer], BigInt(42), tx, "reverted")(expected), "failed");
  assert.equal(await create([used, transfer], BigInt(42), tx, "success", 84532)(expected), "pending");
  assert.equal(await create([used, transfer], BigInt(42), unrelated)(expected), "pending");
  assert.equal(await create([used, transfer], BigInt(42), tx, "success", 8453, unrelated)(expected), "pending");
  assert.equal(await create([used, transfer], BigInt(42), tx, "success", 8453, tx, BigInt(validBefore))(expected), "failed");
});

test("live settlement cannot activate from default or partial configuration", () => {
  assert.equal(resolvePaymentGate({}), undefined);
  assert.equal(resolvePaymentGate({ AGENTRAIL_X402_LIVE_ENABLED: "true" }), undefined);
  assert.throws(() => resolvePaymentGate({ AGENTRAIL_X402_MODE: "cdp" }));
  assert.throws(() => resolvePaymentGate({ AGENTRAIL_X402_MODE: "mock", AGENTRAIL_X402_PROOF_UNITS: "-50000" }));
  assert.throws(() => resolvePaymentGate({ AGENTRAIL_X402_MODE: "mock", AGENTRAIL_ORIGIN: "https://agentrail.xyz" }));
});

test("a failed preparation never settles and a failed publication retries after the same confirmation", async () => {
  const { gate, backend, store, counts } = setup();
  let badResult = true;
  let failPublication = true;
  const route = createProofReportHandler({ payment: gate, explicit: true, backend, store: { get: store.get,
    async put(report) {
      if (failPublication) { failPublication = false; throw new Error("storage failure"); }
      return store.put(report);
    },
  }, async generate() {
    counts.work++;
    if (badResult) { badResult = false; return { status: "scan-unavailable" }; }
    return { status: "ready", envelope: sample };
  } });
  const header = encodeHeader(signOffer(await route(proofRequest())));
  const failedPrepare = await route(proofRequest({ header }));
  assert.equal(failedPrepare.status, 503);
  assert.equal(counts.settlements, 0);
  assert.equal(failedPrepare.headers.has("PAYMENT-RESPONSE"), false);
  const failedPublish = await route(proofRequest({ header }));
  assert.equal(failedPublish.status, 503);
  assert.equal(failedPublish.headers.has("PAYMENT-RESPONSE"), false);
  assert.equal(await store.get(sample.contentHash), null);
  assert.equal((await route(proofRequest({ header }))).status, 201);
  assert.equal(counts.work, 2);
  assert.equal(counts.settlements, 1);
  assert.equal(counts.confirms, 1);
});

test("a lost submission checkpoint response parks the payment without calling settle", async () => {
  const store = createMemoryStore(() => milliseconds);
  const ambiguous: AtomicStore = {
    read: store.read,
    async swap(key, expected, value, ttl, before) {
      const saved = await store.swap(key, expected, value, ttl, before);
      if (saved && key.startsWith("x402:mock:") && value?.includes('"phase":"submitting"')) {
        throw new Error("database write acknowledged but caller disconnected");
      }
      return saved;
    },
  };
  const { handler, counts } = setup({ backend: ambiguous });
  const first = handler();
  const header = encodeHeader(signOffer(await first(proofRequest())));
  assert.equal((await first(proofRequest({ header }))).status, 503);
  const retry = await handler()(proofRequest({ header }));
  assert.equal((await retry.json()).error.code, "settlement-uncertain");
  assert.equal(counts.settlements, 0);
  assert.equal(counts.work, 1);
});

test("gateway subjects cannot redeem or replay another subject's authorization", async () => {
  const backend = createMemoryStore(() => milliseconds);
  let verifications = 0;
  const mock = createMockFacilitator();
  const gate = createPaymentGate({ mode: "cdp", origin, backend, prices, recipient: mockRecipient, async confirm() { return "confirmed"; },
    facilitator: { verify(input) { verifications++; return mock.verify(input); }, settle: mock.settle },
  });
  const handler = createProofReportHandler({ payment: gate, backend, explicit: true,
    store: createSharedProofReportStore(backend), async generate() { return { status: "ready", envelope: sample }; },
  });
  const request = (subject: string, header?: string) => {
    const request = proofRequest({ header });
    request.headers.set("agentrail-pilot-subject", subject);
    return request;
  };
  const a = "authenticated-client-a";
  const b = "authenticated-client-b";
  assert.equal((await handler(proofRequest())).status, 403);
  const authorized = signOffer(await handler(request(a)));
  const other = signOffer(await handler(request(b)));
  assert.notEqual(authorized.accepted.payTo, other.accepted.payTo);
  const captured = encodeHeader(authorized);
  assert.equal((await handler(request(b, captured))).status, 400);
  assert.equal(verifications, 0);
  assert.equal((await handler(request(a, captured))).status, 201);
  assert.equal((await handler(request(b, captured))).status, 400);
  assert.equal(verifications, 1);
});


test("payment-off rejects stale signed requests before evidence generation or reconciliation", async () => {
  const handler = createProofReportHandler({ async generate() { assert.fail("Payment-disabled retry ran proof generation."); } });
  const reply = await handler(proofRequest({ header: "stale-payment" }));
  assert.equal(reply.status, 503);
  assert.equal((await reply.json()).error.code, "payment-disabled");
  const reconcile = createReconciliationHandler(() => assert.fail("Payment-disabled retry reached the RPC."));
  const result = await reconcile(new Request(origin + reconciliationPath + `?wallet=${payer}&from=59089802&to=59089802`, {
    headers: { "PAYMENT-SIGNATURE": "stale-payment" },
  }));
  assert.equal(result.status, 503);
  assert.equal((await result.json()).error.code, "payment-disabled");
});

test("client-selected nonce cannot be spent twice across independently bound quotes", async () => {
  const { handler, counts } = setup();
  const a = handler();
  const b = handler();
  const keyA = "nonce-cross-quote-a";
  const keyB = "nonce-cross-quote-b";
  const first = signOffer(await a(proofRequest({ key: keyA })), { nonce: tx });
  const offer = await b(proofRequest({ key: keyB }));
  const second = signOffer(offer, { nonce: tx });
  assert.notEqual(first.accepted.payTo, second.accepted.payTo);
  const [one, two] = await Promise.all([
    a(proofRequest({ key: keyA, header: encodeHeader(first) })),
    b(proofRequest({ key: keyB, header: encodeHeader(second) })),
  ]);
  assert.deepEqual([one.status, two.status].sort(), [201, 409]);
  const blocked = one.status === 409 ? one : two;
  assert.equal((await blocked.json()).error.code, "authorization-claimed");
  assert.equal(counts.settlements, 1);
  assert.equal(counts.work, 1);
});

test("settlement recovery records matching independent evidence and releases only the staged result", async () => {
  let clock = milliseconds;
  const backend = createMemoryStore(() => clock);
  const store = createSharedProofReportStore(backend);
  const options = { mode: "cdp" as const, origin, backend, prices };
  const mock = createMockFacilitator();
  let settles = 0;
  let generates = 0;
  const route = (gate: ReturnType<typeof createPaymentGate>) => createProofReportHandler({
    backend, explicit: true, payment: gate, store, async generate() {
      generates++;
      return { status: "ready", envelope: sample };
    },
  });
  const original = route(createPaymentGate({ ...options, recipient: mockRecipient, async confirm() { return "pending"; }, facilitator: {
    verify: mock.verify,
    async settle() { settles++; throw new Error("simulated lost successful response"); },
  } }));
  const recovering = route(createPaymentGate(options));
  const request = (header?: string) => {
    const message = proofRequest({ header });
    message.headers.set("agentrail-pilot-subject", "authenticated-recovery-test");
    return message;
  };
  const offer = await original(request());
  const reference = offer.headers.get("Agentrail-Payment-Recovery")!;
  const payment = signOffer(offer);
  const header = encodeHeader(payment);
  assert.equal((await recovering(request())).status, 503);
  assert.equal((await recovering(request(header))).status, 503);
  assert.equal(generates, 0);
  assert.equal((await original(request(header))).status, 503);
  assert.equal((await original(request(header))).status, 503);
  assert.equal(settles, 1);
  assert.equal(await store.get(sample.contentHash), null);

  let otherProviderAgrees = false;
  const reader = (second: boolean): Parameters<typeof createPaymentRecovery>[1][number] => ({
    async confirm(paymentToCheck) {
      assert.equal(paymentToCheck.nonce, payment.payload.authorization.nonce);
      assert.equal(paymentToCheck.requirements.payTo, payment.accepted.payTo);
      return paymentToCheck.transaction === tx && (!second || otherProviderAgrees) ? "confirmed" : "failed";
    },
    async unused() { return null; },
  });
  const recover = createPaymentRecovery(backend, [reader(false), reader(true)]);
  assert.equal((await recover(reference, { action: "inspect" })).status, "submitting");
  assert.equal((await recover(reference, { action: "confirm", transaction: tx })).status, "awaiting-original-attempt");
  clock += 120_001;
  assert.equal((await recover(reference, { action: "confirm", transaction: tx })).status, "evidence-inconclusive");
  otherProviderAgrees = true;
  const unrelated = ("0x" + "1".repeat(64)) as Hex;
  assert.equal((await recover(reference, { action: "confirm", transaction: unrelated })).status, "evidence-inconclusive");
  const attempt = () => recover(reference, { action: "confirm", transaction: tx });
  const outcomes = await Promise.all([attempt(), attempt()]);
  assert(outcomes.some(result => result.status === "confirmed"));
  assert(outcomes.every(result => result.status === "confirmed" || result.status === "state-changed"));
  assert.equal(await store.get(sample.contentHash), null);
  const delivered = await recovering(request(header));
  assert.equal(delivered.status, 201);
  assert.deepEqual((await delivered.json()).envelope, sample);
  assert.equal((await recovering(request(header))).headers.get("payment-response"), delivered.headers.get("payment-response"));
  assert.equal((await recover(reference, { action: "inspect" })).status, "delivered");
  assert.equal(settles, 1);
  assert.equal(generates, 1);
});

test("closing an ambiguous settlement requires finalized, expired and unused Base USDC authorization evidence", async () => {
  let clock = milliseconds;
  const backend = createMemoryStore(() => clock);
  const mock = createMockFacilitator();
  const gate = createPaymentGate({ backend, mode: "cdp", origin, recipient: mockRecipient, prices,
    async confirm() { return "pending"; },
    facilitator: { verify: mock.verify, async settle() { throw new Error("fixture timeout"); } },
  });
  const route = createProofReportHandler({ backend, payment: gate, explicit: true, store: createSharedProofReportStore(backend),
    async generate() { return { status: "ready", envelope: sample }; },
  });
  const request = (header?: string) => {
    const message = proofRequest({ header, key: null });
    message.headers.set("agentrail-pilot-subject", "authenticated-recovery-test");
    return message;
  };
  const offer = await route(request());
  const reference = offer.headers.get("Agentrail-Payment-Recovery")!;
  const payment = signOffer(offer);
  assert.equal((await route(request(encodeHeader(payment)))).status, 503);
  clock += 120_001;
  let timestamp = BigInt(payment.payload.authorization.validBefore) - BigInt(1);
  let providerBUsed = false;
  let canonical = false;
  const reader = (isB: boolean) => createUnusedAuthorizationReader(() => ({
    async getChainId() { return 8453; },
    async getBlock(input) {
      return { hash: "blockNumber" in input && !canonical ? ("0x" + "e".repeat(64)) as Hex : tx, number: BigInt(5), timestamp };
    },
    async readContract(input) {
      assert.equal(input.address, usdc);
      assert.equal(input.blockHash, tx);
      assert.equal(input.requireCanonical, true);
      assert.deepEqual(input.args, [payment.payload.authorization.from, payment.payload.authorization.nonce]);
      return isB && providerBUsed;
    },
  }));
  const unspent = (flag: boolean) => ({ async confirm() { return "failed" as const; }, unused: reader(flag) });
  const closed = createPaymentRecovery(backend, [unspent(false), unspent(true)]);
  const close = () => closed(reference, { action: "close-unused" });
  assert.equal((await close()).status, "evidence-inconclusive");
  timestamp++;
  assert.equal((await close()).status, "evidence-inconclusive");
  canonical = true;
  providerBUsed = true;
  assert.equal((await close()).status, "evidence-inconclusive");
  providerBUsed = false;
  assert.equal((await close()).status, "rejected");
  assert.equal((await route(request(encodeHeader(payment)))).status, 402);
});
