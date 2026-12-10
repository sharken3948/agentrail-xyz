import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const api = "/api/v1/proof-reports";
const sampleWallet = "0x03a76CD88814C9fcF57d12D7C1c0E2969E613e31";

export async function consumeProofApi(origin, query, outputPath) {
  const base = new URL(origin);
  const measurements = {};
  async function request(label, path, status, body) {
    const started = performance.now();
    const response = await fetch(new URL(path, base), {
      redirect: "error", signal: AbortSignal.timeout(25_000),
      ...(body === undefined ? {} : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      }),
    });
    const bytes = await response.text();
    assert.equal(response.status, status, `${label}: ${bytes.slice(0, 300)}`);
    measurements[label] = { elapsedMs: +(performance.now() - started).toFixed(2), responseBytes: Buffer.byteLength(bytes) };
    return { data: JSON.parse(bytes), headers: response.headers };
  }

  const { data: generated, headers } = await request("generate", api + "/generate", 201, query);
  const expectedHash = generated.envelope.contentHash;
  assert.match(expectedHash, /^[0-9a-f]{64}$/);
  const path = `${api}/${expectedHash}`;
  assert.equal(generated.links.json, path);
  assert.equal(headers.get("location"), path);
  const { data: envelope } = await request("retrieve", path, 200);
  assert.deepEqual(envelope, generated.envelope);
  assert.equal(envelope.report.chainId, 8453);
  assert.equal(envelope.report.wallet.toLowerCase(), query.wallet.toLowerCase());
  assert.equal(envelope.report.coverage.scope.source, query.source);
  assert.equal(envelope.report.coverage.providerCompleteness, "unknown");
  if (query.source === "live") {
    assert.equal(envelope.report.coverage.scope.from, query.from);
    assert.equal(envelope.report.coverage.scope.to, query.to);
  }

  const { data: verdict } = await request("verify", api + "/verify", 200, { expectedHash, envelope });
  assert.deepEqual(verdict, { valid: true, contentHash: expectedHash, verification: "sha256-and-v1-consistency",
    chainReplayed: false, providerCompleteness: "unknown" });
  const modified = structuredClone(envelope);
  modified.report.performance.grossUsdcRaw += "1";
  const { data: rejection } = await request("tampered", api + "/verify", 422, { expectedHash, envelope: modified });
  assert.equal(rejection.error.code, "hash-mismatch");

  if (outputPath) await writeFile(outputPath, JSON.stringify(envelope), { flag: "wx" });
  return { expectedHash, verifiedTrades: envelope.report.verifiedTrades.length,
    traversalComplete: envelope.report.coverage.traversalComplete, measurements };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [origin = "http://localhost:3000", outputPath, queryJson] = process.argv.slice(2);
  const query = queryJson ? JSON.parse(queryJson) : { source: "audit", wallet: sampleWallet };
  console.log(JSON.stringify(await consumeProofApi(origin, query, outputPath), null, 2));
}
