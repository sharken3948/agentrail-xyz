import assert from "node:assert/strict";
import { test } from "node:test";
import { ECDH } from "node:crypto";
import { getAddress, keccak256, type Hash, type Hex } from "viem";
import { HDKey } from "viem/accounts";
import { recipientFromPublicKey } from "../lib/payments/recipient";
import { createReconciliationHandler, type ReconciliationResult } from "../lib/reconciliation/api";
import { auditCases, auditTransport, collectWindow, compareProviderEvidence, requireProviders, runLiveAudit,
  summarizeLatency, tokenFlows, validateCase } from "../scripts/live-audit";
import { phase7Trades, replayClient } from "./fixtures/phase7-replay";

const lower = (value: string) => value.toLowerCase();
const demoCase = auditCases[6];
const endpoint = "http://localhost/api/v1/b20/reconcile?";
type Row = ReconciliationResult["verifiedTrades"][number];

function flowReference({ tx }: typeof demoCase) {
  return tx.walletFlows.map(({ index, token, direction, raw }) => ({ index, token: lower(token), direction, raw }));
}

async function replay(sample: typeof demoCase) {
  const { tx } = sample;
  const query = new URLSearchParams({ wallet: tx.wallet, from: String(tx.block), to: String(tx.block) });
  const handler = createReconciliationHandler(() => replayClient().client);
  const response = await handler(new Request(endpoint + query));
  assert.equal(response.status, 200);
  return await response.json() as ReconciliationResult;
}

test("checked-in manifest pairs 24 receipts from 13 wallets and validates the nine captured fills", async () => {
  assert.equal(auditCases.length, 24);
  assert.equal(new Set(auditCases.map(sample => lower(sample.tx.wallet))).size, 13);
  const references = new Map(phase7Trades.map(row => [lower(row.hash), row]));
  let buys = 0;
  let sells = 0;
  for (const sample of auditCases) {
    const capture = references.get(lower(sample.tx.hash));
    if (!capture) continue;
    const page = await replay(sample);
    const rows = [...page.verifiedTrades, ...page.transferOnly, ...page.unclassified];
    const result = validateCase(sample, rows, capture.blockHash as Hash, tokenFlows(capture.logs, capture.wallet));
    buys += result.buys;
    sells += result.sells;
  }
  assert.deepEqual({ buys, sells }, { buys: 4, sells: 5 });
});

test("missing reviewed evidence, changed settlement and cross-provider disagreement fail checks", async () => {
  const page = await replay(demoCase);
  const [row] = page.verifiedTrades;
  const hash = row.blockHash as Hash;
  assert.throws(() => validateCase(demoCase, [], hash, flowReference(demoCase)), /reviewed-transfer-coverage/);
  assert.throws(() => validateCase(demoCase, [row], hash, []), /reviewed-usdc-flow/);
  assert.throws(() => validateCase(demoCase, [row], hash, flowReference(demoCase).filter(flow => flow.direction === "out")), /reviewed-token-flow/);
  const wrong = { ...row, settlement: { ...row.settlement!, rawQuantity: "1" } };
  assert.throws(() => validateCase(demoCase, [wrong], hash, flowReference(demoCase)), /reviewed-settlement/);
  const changed = { ...row, classification: "UNCLASSIFIED" as const };
  assert.throws(() => validateCase(demoCase, [changed], hash, flowReference(demoCase)), /reviewed-classification/);
  assert.deepEqual(compareProviderEvidence([{ a: 1 }], [{ a: 2 }]), [auditCases[0].tx.hash]);
});

test("single-block traversal keeps the fingerprint and rejects gaps, omitted rows and duplicated pages", async () => {
  const page = await replay(demoCase);
  const [row] = page.verifiedTrades;
  const { wallet, block } = demoCase.tx;
  const fingerprint = "a".repeat(64);
  const second = { ...row, evidence: { ...row.evidence, transferLogIndex: row.evidence.transferLogIndex + 1 } };
  const reply = (rows: Row[], next: ReconciliationResult["pagination"]["next"], count: number) => ({
    ...page, verifiedTrades: rows.map(item => ({ ...item, evidence: { ...item.evidence, gaps: [] } })),
    coverage: { ...page.coverage, windowMatchingLogs: count, pageRows: rows.length, pageEvidenceComplete: true, rowsWithEvidenceGaps: 0 },
    pagination: { ...page.pagination, next },
  });
  const first = reply([row], { end: String(block), offset: 1, windowFingerprint: fingerprint }, 2);
  const next = reply([second], null, 2);
  assert.equal((await collectWindow(async query => {
    if (!query.has("offset")) return first;
    assert.equal(query.get("windowFingerprint"), fingerprint);
    assert.equal(query.get("end"), String(block));
    return next;
  }, wallet, block)).length, 2);
  await assert.rejects(collectWindow(async () => page, wallet, block), /incomplete-window-evidence/);
  await assert.rejects(collectWindow(async () => reply([row], null, 2), wallet, block), /window-count-or-duplicate/);
  await assert.rejects(collectWindow(async query => query.has("offset") ? reply([row], null, 2) : first, wallet, block), /window-count-or-duplicate/);
});

test("RPC monitoring blocks nonread methods, counts transport and JSON-RPC limits and keeps endpoint text out of metrics", async () => {
  const endpoint = "https://separate.invalid/private-example-token";
  for (const scenario of ["http-429", "rpc-limit", "transport"] as const) {
    let calls = 0;
    const probe = auditTransport(async () => {
      calls++;
      if (scenario === "transport") throw new Error("private-example-token");
      if (scenario === "http-429") return Response.json({ error: "quota" }, { status: 429 });
      return Response.json({ jsonrpc: "2.0", id: 0, error: { code: -32005, message: "limit exceeded" } });
    });
    await assert.rejects(probe.checkedFetch(endpoint, { body: JSON.stringify({ method: "eth_sendRawTransaction" }) }), /not-allowed/);
    const client = probe.client(AbortSignal.timeout(1_000), endpoint);
    await assert.rejects(client.getChainId());
    assert.equal(probe.metrics.requests, 1);
    assert.equal(probe.metrics.rpcErrors, 1);
    assert.equal(probe.metrics.methods.eth_chainId, 1);
    assert.equal(probe.metrics.transportErrors, scenario === "transport" ? 1 : 0);
    assert.equal(probe.metrics.rateLimits, scenario === "transport" ? 0 : 1);
    if (scenario !== "transport") {
      await assert.rejects(client.getChainId());
      assert.equal(calls, 1);
    }
    assert.doesNotMatch(JSON.stringify(probe.metrics), /private-example-token|separate\.invalid/);
  }
  assert.deepEqual(summarizeLatency([30, 1, 20]), { samples: 3, p50Ms: 20, p95Ms: 30, maxMs: 30 });
});

test("provider configuration rejects missing, repeated and insecure endpoints without quoting inputs", () => {
  assert.deepEqual(requireProviders("https://a.example/one", "https://b.example/two"),
    ["https://a.example/one", "https://b.example/two"]);
  for (const [a, b] of [["https://a.example/secret-one", "https://a.example./secret-two"],
    ["http://a.example/secret", "https://b.example/secret"], [undefined, "https://b.example/secret"]]) {
    assert.throws(() => requireProviders(a, b), error => error instanceof Error && !error.message.includes("secret"));
  }
});

test("dual-provider run labels injected evidence and fails on wrong chain or rate limit without leaking provider URLs", async () => {
  const result = await runLiveAudit(["https://a.example/secret-a", "https://b.example/secret-b"], async (input, init) => {
    const { id, method } = JSON.parse(String(init?.body));
    const respond = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "eth_chainId") return respond(String(input).includes("a.example") ? "0x2105" : "0x1");
    if (method === "eth_getBlockByNumber") return respond({ number: "0x4000000", hash: "0x" + "1".repeat(64) });
    assert.equal(method, "eth_getLogs");
    return Response.json({ error: "quota" }, { status: 429 });
  });
  assert.equal(result.source, "injected-fixture");
  assert.equal(result.passed, false);
  assert.deepEqual(result.providers.map(provider => provider.failure?.code), ["provider-rate-limited", "wrong-chain"]);
  assert.doesNotMatch(JSON.stringify(result), /secret-|\.example/);
});

test("recipient derivation uses all 128 quote bits and preserves public BIP-32 path recovery", () => {
  // BIP-32 test vector 1, public m/0H and its published non-hardened child.
  const vector = "xpub68Gmy5EdvgibQVfPdqkBBCHxA5htiqg55crXYuXoQRKfDBFA1WEjWgP6LHhwBZeNK1VTsfTFUHCdrfp1bgwQ9xv5ski8PX9rL2dZXvgGDnw";
  const child = "xpub6ASuArnXKPbfEwhqN6e3mwBcDTgzisQN1wXN9BJcM47sSikHjJf3UFHKkNAWbWMiGj7Wf5uMash7SyYq527Hqck2AxYysAA7xmALppuCkwQ";
  const branch = HDKey.fromExtendedKey(vector);
  assert.equal(branch.deriveChild(1).publicExtendedKey, child);
  assert.throws(() => recipientFromPublicKey(child), /hardened-branch/);
  const address = recipientFromPublicKey(vector);
  const ids = ["00000000000000000000000000000000", "00000000000000000000000000000001",
    "10000000000000000000000000000000", "00000000000000000000000080000000", "ffffffffffffffffffffffffffffffff"];
  for (const id of ids) {
    const bits = BigInt("0x" + id).toString(2).padStart(128, "0");
    const indices = [bits.slice(0, 4), bits.slice(4, 35), bits.slice(35, 66), bits.slice(66, 97), bits.slice(97)];
    const key = branch.derive("m/" + indices.map(index => parseInt(index, 2)).join("/"));
    assert.equal(key.privateKey, null);
    const uncompressed = ECDH.convertKey(key.publicKey!, "secp256k1", undefined, "hex", "uncompressed");
    const independentlyEncoded = getAddress("0x" + keccak256(("0x" + uncompressed.slice(2)) as Hex).slice(-40));
    assert.equal(address(id), independentlyEncoded);
  }
  assert.equal(new Set(ids.map(address)).size, ids.length);
  assert.throws(() => address("f".repeat(33)), /quote identifier/);
});
