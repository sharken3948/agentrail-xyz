import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mockSignature } from "../lib/payments/mock";
import { decodePayment, encodeHeader, network, usdc, type Authorization, type Payload } from "../lib/payments/protocol";
import { proofReportGenerate, proofSampleWallet } from "../lib/proof-reports/contract";

async function main() {
  const origin = process.argv[2] ?? "http://localhost:3000";
  assert.match(origin, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/);
  const path = origin + proofReportGenerate;
  const body = JSON.stringify({ source: "audit", wallet: proofSampleWallet });
  const headers = { "Content-Type": "application/json", "Idempotency-Key": randomUUID() };
  const post = (extra = {}) => fetch(path, { method: "POST", body, headers: { ...headers, ...extra },
    redirect: "error", signal: AbortSignal.timeout(15_000) });
  const quote = await post();
  assert.equal(quote.status, 402);
  assert.equal(quote.headers.get("Agentrail-Payment-Mode"), "mock");
  const offer = decodePayment(quote.headers.get("PAYMENT-REQUIRED")!) as {
    x402Version: 2; resource: Payload["resource"]; accepts: Payload["accepted"][];
  };
  const [terms] = offer.accepts;
  assert.equal(offer.x402Version, 2);
  assert.equal(offer.resource.url, path);
  assert.equal(terms.asset, usdc);
  assert.equal(terms.network, network);
  assert.match(terms.payTo, /^0x[0-9a-f]{40}$/i);
  const auth: Authorization = {
    from: proofSampleWallet, to: terms.payTo, value: terms.amount, validAfter: String(Math.floor(Date.now() / 1000) - 10),
    validBefore: String(Math.floor(Date.now() / 1000) + terms.maxTimeoutSeconds),
    nonce: `0x${randomBytes(32).toString("hex")}`,
  };
  const signed = { "PAYMENT-SIGNATURE": encodeHeader({ x402Version: 2, resource: offer.resource,
    accepted: terms, payload: { authorization: auth, signature: mockSignature(auth) } }) };
  const paid = await post(signed);
  assert.equal(paid.status, 201);
  assert.equal(paid.headers.get("Agentrail-Payment-Mode"), "mock");
  const first = await paid.json();
  const replay = await post(signed);
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get("PAYMENT-RESPONSE"), paid.headers.get("PAYMENT-RESPONSE"));
  assert.deepEqual(await replay.json(), first);
  console.log(JSON.stringify({ mode: "mock", reportHash: first.envelope.contentHash, replayed: true }));
}
main().catch(error => { console.error(error instanceof Error ? error.message : "Mock flow failed."); process.exitCode = 1; });
