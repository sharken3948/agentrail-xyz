import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import { encodeAbiParameters, encodeEventTopics, parseAbi, recoverTypedDataAddress, type Hex } from "viem";
import { generatePrivateKey, HDKey, privateKeyToAccount } from "viem/accounts";
import { createCdpFacilitator } from "../lib/payments/cdp";
import { createPaymentGate } from "../lib/payments/gate";
import { network, usdc, type FacilitatorRequest, type Payload } from "../lib/payments/protocol";
import { createReceiptConfirmer } from "../lib/payments/receipt";
import { recipientFromPublicKey } from "../lib/payments/recipient";
import { proofReportGenerate, proofSampleWallet } from "../lib/proof-reports/contract";
import { createProofReportHandler } from "../lib/proof-reports/http";
import { createSharedProofReportStore } from "../lib/proof-reports/store";
import { lookupAuditedPerformance } from "../lib/performance/audit";
import { generateProofReport } from "../lib/proof-reports/report";
import { createReconciliationHandler } from "../lib/reconciliation/api";
import { reconciliationPath } from "../lib/reconciliation/contract";
import { createMemoryStore } from "../lib/storage/atomic";
import { replayClient } from "../tests/fixtures/phase7-replay";

async function main() {
  const root = process.argv[2];
  assert(root && isAbsolute(root), "Pass the absolute temporary directory containing the official x402 packages.");
  const load = createRequire(join(root, "package.json"));
  for (const pkg of ["core", "evm"]) {
    const { version } = JSON.parse(readFileSync(join(root, "node_modules/@x402", pkg, "package.json"), "utf8"));
    assert.equal(version, "2.31.0");
  }
  const { x402Client } = load("@x402/core/client");
  const { decodePaymentRequiredHeader, encodePaymentSignatureHeader, decodePaymentResponseHeader } = load("@x402/core/http");
  const { ExactEvmScheme } = load("@x402/evm/exact/client");
  const signer = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client().register(network, new ExactEvmScheme(signer));
  const branch = HDKey.fromMasterSeed(Buffer.alloc(32, 42)).derive("m/44'/60'/17'");
  const recipient = recipientFromPublicKey(branch.publicExtendedKey);

  // The in-process fixture admits genuine SDK signatures and supplies synthetic receipts.
  // All facilitator calls and RPC reads terminate in this process.
  const origin = "https://agentrail.example";
  const backend = createMemoryStore();
  const store = createSharedProofReportStore(backend);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const cdps = Buffer.concat([privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32),
    publicKey.export({ format: "der", type: "spki" }).subarray(-32)]).toString("base64");
  const tx = ("0x" + "a".repeat(64)) as Hex;
  const reconciliationTx = ("0x" + "c".repeat(64)) as Hex;
  const hash = ("0x" + "b".repeat(64)) as Hex;
  const events = parseAbi(["event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
    "event Transfer(address indexed from, address indexed to, uint256 value)"]);
  const settlements = new Map<Hex, FacilitatorRequest>();
  let finalized = false;
  const counts = { verify: 0, settle: 0, prepare: 0 };
  const facilitator = createCdpFacilitator("fixture-only", cdps, async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.cdp.coinbase.com");
    const operation = url.pathname.endsWith("/verify") ? "verify" : "settle";
    counts[operation]++;
    const body = JSON.parse(String(init?.body)) as FacilitatorRequest;
    const { authorization, signature } = body.paymentPayload.payload;
    assert.equal(authorization.to, body.paymentRequirements.payTo);
    assert.equal(authorization.value, body.paymentRequirements.amount);
    const recovered = await recoverTypedDataAddress({
      domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: usdc },
      types: { TransferWithAuthorization: [
        { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      ] }, primaryType: "TransferWithAuthorization",
      message: { ...authorization, value: BigInt(authorization.value),
        validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) }, signature,
    });
    if (operation === "verify") {
      return recovered === authorization.from && recovered === signer.address ?
        Response.json({ isValid: true, payer: recovered }) :
        Response.json({ isValid: false, invalidReason: "invalid_exact_evm_payload_signature" });
    }
    assert.equal(recovered, signer.address);
    const transaction = body.paymentRequirements.amount === "50000" ? tx : reconciliationTx;
    settlements.set(transaction, body);
    return Response.json({ success: false, errorReason: "settlement_pending", transaction, network }, { status: 500 });
  });
  const block = { number: BigInt(10), hash, timestamp: BigInt(Math.floor(Date.now() / 1_000)) };
  const confirm = createReceiptConfirmer(() => ({
    async getChainId() { return 8453; },
    async getBlock(input) { return "blockTag" in input && !finalized ? { ...block, number: BigInt(9) } : block; },
    async getTransactionReceipt({ hash: transaction }) {
      const settled = settlements.get(transaction);
      assert(settled);
      const { from, to, nonce, value } = settled.paymentPayload.payload.authorization;
      const log = { address: usdc, removed: false, blockHash: hash, transactionHash: transaction, blockNumber: block.number };
      return { transactionHash: transaction, blockHash: hash, blockNumber: block.number, status: "success", logs: [
        { ...log, logIndex: 7, data: "0x", topics: encodeEventTopics({ abi: events, eventName: "AuthorizationUsed",
          args: { authorizer: from, nonce } }) as [Hex, ...Hex[]] },
        { ...log, logIndex: 8, data: encodeAbiParameters([{ type: "uint256" }], [BigInt(value)]),
          topics: encodeEventTopics({ abi: events, eventName: "Transfer", args: { from, to } }) as [Hex, ...Hex[]] },
      ] };
    },
  }));
  const envelope = generateProofReport({ ...lookupAuditedPerformance(proofSampleWallet)!, generatedAt: new Date().toISOString() });
  const gate = () => createPaymentGate({ mode: "cdp", origin, recipient, prices: { reconciliation: "20000", proof: "50000" },
    backend, facilitator, confirm });
  const handler = () => createProofReportHandler({ explicit: true, payment: gate(), backend, store, async generate() {
    counts.prepare++;
    return { status: "ready", envelope };
  } });
  const primary = handler();
  const replica = handler();
  const submit = (headers: Record<string, string> = {}, includeIdentity = false, key?: string) =>
    new Request(origin + proofReportGenerate, { method: "POST", body: JSON.stringify({
      wallet: proofSampleWallet, source: "audit", includeIdentity,
    }), headers: { "content-type": "application/json", "agentrail-pilot-subject": "fixture-authenticated-subject",
      ...(key ? { "idempotency-key": key } : {}), ...headers } });
  const initial = await primary(submit());
  assert.equal(initial.status, 402);
  const offer = decodePaymentRequiredHeader(initial.headers.get("payment-required")!);
  assert.equal(offer.resource.url, origin + proofReportGenerate);
  assert.equal(offer.accepts[0].network, network);
  assert.equal(offer.accepts[0].asset, usdc);
  assert.equal(offer.accepts[0].amount, "50000");
  const quoteId = BigInt("0x" + offer.accepts[0].extra.quoteId);
  const path = [124, 93, 62, 31, 0].map(shift => String((quoteId >> BigInt(shift)) & BigInt(0x7fffffff))).join("/");
  const offlineAddress = privateKeyToAccount(`0x${Buffer.from(branch.derive("m/" + path).privateKey!).toString("hex")}`).address;
  assert.equal(offlineAddress, offer.accepts[0].payTo);
  const payment = await client.createPaymentPayload(offer) as Payload;
  assert.equal(payment.payload.authorization.to, offer.accepts[0].payTo);
  assert.equal(payment.accepted.extra.quoteId, offer.accepts[0].extra.quoteId);
  assert.match(payment.payload.authorization.nonce, /^0x[0-9a-f]{64}$/);
  const signature = { "payment-signature": encodePaymentSignatureHeader(payment) };
  const another = await primary(submit({}, true, "another-purchase"));
  assert.equal(another.status, 402);
  const otherOffer = decodePaymentRequiredHeader(another.headers.get("payment-required")!);
  assert.notEqual(otherOffer.accepts[0].payTo, payment.accepted.payTo);
  const retarget = { ...payment, resource: otherOffer.resource, accepted: otherOffer.accepts[0] };
  assert.equal((await replica(submit({ "payment-signature": encodePaymentSignatureHeader(retarget) }, true, "another-purchase"))).status, 400);
  assert.deepEqual(counts, { verify: 0, settle: 0, prepare: 0 });

  const pending = await primary(submit(signature));
  assert.equal(pending.status, 503);
  assert.equal((await pending.json()).error.code, "settlement-pending");
  assert.equal(decodePaymentResponseHeader(pending.headers.get("payment-response")!).transaction, tx);
  assert.equal(await store.get(envelope.contentHash), null);
  finalized = true;
  const paid = await replica(submit(signature));
  assert.equal(paid.status, 201);
  const receipt = decodePaymentResponseHeader(paid.headers.get("payment-response")!);
  assert.equal(receipt.success, true);
  assert.equal(receipt.transaction, tx);
  assert.equal(receipt.network, network);
  assert.deepEqual((await paid.json()).envelope, envelope);
  assert.deepEqual(await store.get(envelope.contentHash), envelope);
  const replay = await primary(submit(signature));
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get("payment-response"), paid.headers.get("payment-response"));
  assert.deepEqual(counts, { verify: 1, settle: 1, prepare: 1 });
  const proof = { statuses: [402, 503, 201, 201], ...counts };

  let scans = 0;
  const reconcile = createReconciliationHandler(() => { scans++; return replayClient().client; }, { backend, payment: gate() });
  const lookup = (headers: Record<string, string> = {}) => new Request(
    `${origin}${reconciliationPath}?wallet=${proofSampleWallet}&from=59089802&to=59089802`,
    { headers: { "agentrail-pilot-subject": "fixture-authenticated-subject", "idempotency-key": "fixture-reconciliation", ...headers } });
  const reconciliationOffer = await reconcile(lookup());
  assert.equal(reconciliationOffer.status, 402);
  const requirements = decodePaymentRequiredHeader(reconciliationOffer.headers.get("payment-required")!);
  assert.equal(requirements.accepts[0].amount, "20000");
  assert.notEqual(requirements.accepts[0].payTo, offer.accepts[0].payTo);
  assert.equal(scans, 0);
  const authorized = { "payment-signature": encodePaymentSignatureHeader(await client.createPaymentPayload(requirements)) };
  const reconciliation = await reconcile(lookup(authorized));
  assert.equal(reconciliation.status, 200);
  assert.equal(decodePaymentResponseHeader(reconciliation.headers.get("payment-response")!).transaction, reconciliationTx);
  assert.equal((await reconciliation.json()).verifiedTrades.length, 1);
  const reconciliationReplay = await reconcile(lookup(authorized));
  assert.equal(reconciliationReplay.status, 200);
  assert.equal(reconciliationReplay.headers.get("payment-response"), reconciliation.headers.get("payment-response"));
  assert.deepEqual(counts, { verify: 2, settle: 2, prepare: 1 });
  assert.equal(scans, 1);
  console.log(JSON.stringify({ sdk: "2.31.0", mode: "in-process-fixtures", proof,
    reconciliation: { statuses: [402, 200, 200], verify: 1, settle: 1, scans } }));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
