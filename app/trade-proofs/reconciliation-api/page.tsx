import type { Metadata } from "next";
import Link from "next/link";
import { ReconciliationTester } from "@/components/reconciliation-tester";
import { b20Assets } from "@/lib/b20/assets";
import { maxRange, pageSize, scanWindow } from "@/lib/b20/evidence";
import { pilotLimits, reconciliationPath } from "@/lib/reconciliation/contract";
import { deployment } from "@/lib/storage/runtime";

export const metadata: Metadata = { title: "B20 Reconciliation API" };
export const dynamic = "force-dynamic";

const sample = {
  wallet: "0x03a76CD88814C9fcF57d12D7C1c0E2969E613e31",
  from: "59089802",
  to: "59089802",
  asset: "MSTRc",
};

export default function ReconciliationApiPage() {
  const sampleQuery = new URLSearchParams(sample).toString();
  return <div className="page-body">
    <Link className="back-link" href="/trade-proofs/wallets">‹ &nbsp; Base Wallet Evidence</Link>
    <div className="page-heading">
      <h1>B20 Reconciliation API</h1>
      <p>Verify wallet trades and inspect receipt evidence on finalized Base Mainnet blocks.</p>
    </div>
    {deployment.features.liveScans ? <ReconciliationTester sample={sample} assets={b20Assets.map(asset => asset.symbol)} /> :
      <p>Live reconciliation is unavailable in this beta. <Link className="text-link" href="/trade-proofs/wallets/performance">Open reviewed evidence →</Link></p>}
    <section className="panel standalone identity-panel b20-panel reconciliation-docs" aria-labelledby="api-reference">
      <h2 id="api-reference">API reference</h2>
      <pre className="reconciliation-json" tabIndex={0} aria-label="Example API request"><code>GET {reconciliationPath}?{sampleQuery}</code></pre>
      <dl>
        <dt><code>wallet</code></dt><dd>Required nonzero Base address.</dd>
        <dt><code>from</code>, <code>to</code></dt><dd>Required inclusive finalized bounds, up to {maxRange.toLocaleString("en-US")} blocks.</dd>
        <dt><code>asset</code></dt><dd>Optional B20 symbol or contract address. The default covers all ten supported assets.</dd>
        <dt>Pagination</dt><dd>Send the fields from <code>pagination.next</code> with the original query, including <code>windowFingerprint</code> when present. If the window changes, restart the query. Each request scans up to {scanWindow} blocks and returns up to {pageSize} observations. An empty page can still have an older window.</dd>
        <dt>Response</dt><dd>Verified trades, standalone transfers, and unclassified observations appear in separate arrays. Use the block hash and transfer log index to identify each observation. Raw amounts are integer strings. Settlement and scaled shares can be null.</dd>
        <dt>Coverage</dt><dd>Independent provider log completeness is unknown. Check warnings, coverage counts, and per-row evidence gaps. Verification covers supported isolated Slipstream B20/USDC fills.</dd>
        <dt>Limits</dt><dd>{pilotLimits.requestsPerMinute} requests per minute and {pilotLimits.concurrentRequests} concurrent requests per storage namespace in hosted mode. Respect <code>Retry-After</code> on HTTP 429 and 503. The request deadline is {pilotLimits.requestTimeoutMs / 1000} seconds.</dd>
        <dt>Errors</dt><dd>Read <code>error.code</code> and <code>error.message</code> on HTTP 400, 405, 409, 422, 429, 503, or 504.</dd>
      </dl>
    </section>
  </div>;
}
