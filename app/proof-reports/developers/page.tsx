import type { Metadata } from "next";
import Link from "next/link";
import { ProofApiTester } from "@/components/proof-api-tester";
import { deployment } from "@/lib/storage/runtime";
import {
  proofApiLimits, proofOpenApi, proofReportApi, proofReportGenerate, proofReportPath, proofReportVerify, proofSampleWallet,
} from "@/lib/proof-reports/contract";

export const metadata: Metadata = { title: "Proof Report API" };
export const dynamic = "force-dynamic";

export default function ProofApiPage() {
  return <div className="page-body">
    <Link className="back-link" href={proofReportPath}>‹ &nbsp; Proof reports</Link>
    <div className="page-heading">
      <h1>Proof Report API</h1>
      <p>Request, retrieve, and verify frozen B20 wallet evidence from Base Mainnet.</p>
      <a className="text-link" href={proofOpenApi}>OpenAPI 3.1 JSON →</a>
    </div>
    <ProofApiTester canGenerate={deployment.features.reportGeneration} canScan={deployment.features.liveScans} />
    <section className="panel standalone identity-panel b20-panel reconciliation-docs" aria-labelledby="proof-api-reference">
      <h2 id="proof-api-reference">API reference</h2>
      <dl>
        <dt><code>POST {proofReportGenerate}</code></dt>
        <dd>Send a Base wallet and source. Live generation requires both inclusive finalized bounds and accepts up to 2,000 blocks.
          An audit result contains a fixed reviewed sample with unknown historical coverage. ERC-8004 identity is optional.</dd>
        <dt><code>GET {proofReportApi}/{"{hash}"}</code></dt>
        <dd>Retrieve the stored envelope using its 64-character lowercase SHA-256 hash. Anyone with the hash can request the snapshot.</dd>
        <dt><code>POST {proofReportVerify}</code></dt>
        <dd>Send the downloaded <code>envelope</code> and trusted <code>expectedHash</code>. This checks the digest and v1 consistency without replaying the chain.</dd>
        <dt>Coverage</dt>
        <dd>Read <code>coverage.scope</code>, <code>coverage.traversalComplete</code>, and <code>limitations</code> before using totals. Provider log completeness is unknown.</dd>
        <dt>Local pilot rate limits</dt>
        <dd>{proofApiLimits.generation.requestsPerMinute} generation, {proofApiLimits.retrieval.requestsPerMinute} retrieval, and {proofApiLimits.verification.requestsPerMinute} verification requests per minute per pilot namespace in shared mode. On HTTP 429, wait for <code>Retry-After</code>. Payment gating is off by default. If enabled, generation can return HTTP 402 with an x402 quote.</dd>
      </dl>
      <h3>Example request</h3>
      <pre className="reconciliation-json" tabIndex={0} aria-label="Example API request"><code>{`curl -sS http://localhost:3000${proofReportGenerate} \\
  -H 'Content-Type: application/json' \\
  -d '{"wallet":"${proofSampleWallet}","source":"audit"}'`}</code></pre>
    </section>
  </div>;
}
