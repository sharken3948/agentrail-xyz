import type { Metadata } from "next";
import Link from "next/link";
import { generationErrors } from "@/lib/proof-reports/http";
import { auditReportQuery, parseAuditSelection } from "@/lib/proof-reports/audit-scope";
import { proofApiDocs, proofReportApi, proofReportPath, proofSampleWallet } from "@/lib/proof-reports/contract";
import { lookupAuditedPerformance } from "@/lib/performance/audit";
import { parseBaseAddress } from "@/lib/wallets/model";
import { deployment } from "@/lib/storage/runtime";

export const metadata: Metadata = { title: "Create a Proof Report" };
type Query = Partial<Record<"wallet" | "source" | "asset" | "from" | "to" | "agentId" | "error", string | string[]>>;
const field = (value: unknown, length: number) => typeof value === "string" ? value.slice(0, length) : "";
const number = new Intl.NumberFormat("en-US");

function ScopedAuditForm({ query, error }: { query: Query; error: string | null }) {
  const wallet = parseBaseAddress(query.wallet);
  const selection = query.source === "audit" ? parseAuditSelection(query.asset, query.from, query.to) : null;
  if (!wallet || !selection) {
    return <p className="identity-message" role="alert">The reviewed trade selection is incomplete or invalid. Return to the evidence and choose a trade again.</p>;
  }

  const fields = auditReportQuery(wallet, selection);
  const hasEvidence = lookupAuditedPerformance(wallet, selection) !== null;
  return <>
    <dl>
      <dt>Evidence source</dt><dd>Reviewed audit sample</dd>
      <dt>Base wallet</dt><dd>{wallet}</dd>
      <dt>Asset</dt><dd>{selection.asset.symbol}</dd>
      <dt>Selected blocks</dt><dd>{number.format(selection.from)}{selection.from !== selection.to && <>–{number.format(selection.to)}</>}</dd>
    </dl>
    <p>This historical snapshot includes only reviewed receipts matching the wallet, asset, and blocks above. Continuous coverage is unknown. Anyone with the report link can read it.</p>
    {hasEvidence ? <form action={proofReportApi} method="post">
      {Object.entries(fields).map(([name, value]) => <input key={name} name={name} value={value} type="hidden" />)}
      <button className="primary agent-profile-verify" type="submit">Create historical report</button>
    </form> : <p className="identity-message" role="alert">No reviewed receipts match this wallet, asset, and block selection. Choose a different reviewed trade.</p>}
    {hasEvidence && error && <p className="identity-message" role="alert">{error}</p>}
  </>;
}

export default async function ProofReportsPage({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  const error = typeof query.error === "string" && Object.hasOwn(generationErrors, query.error)
    ? generationErrors[query.error as keyof typeof generationErrors] : null;
  const scopedAudit = query.asset !== undefined || query.source === "audit" && (query.from !== undefined || query.to !== undefined);
  const { reportGeneration, liveScans, identityPublication } = deployment.features;
  return <div className="page-body profile">
    <Link className="back-link" href={scopedAudit ? "/trade-proofs/wallets/performance" : "/agents/profile"}>
      ‹ &nbsp; {scopedAudit ? "Reviewed wallet evidence" : "Agent Profile"}
    </Link>
    <div className="page-heading">
      <h1>{reportGeneration ? "Create a Proof Report" : "Proof Reports"}</h1>
      <p>{reportGeneration ? "Freeze Base wallet evidence in a shareable snapshot with a reproducible SHA-256 hash." :
        "Open an existing public report by its share link or check a report’s integrity through the Proof Report API."}</p>
      <Link className="text-link" href={proofApiDocs}>Proof Report API →</Link>
    </div>
    <section className="panel standalone identity-panel agent-profile-panel" aria-labelledby="report-generation">
      <h2 id="report-generation">Report evidence</h2>
      {!reportGeneration ? <>
        <p>New report generation is unavailable in this beta.</p>
        <p><Link className="text-link" href="/trade-proofs/wallets/performance">Open reviewed trade evidence →</Link></p>
      </> : scopedAudit ? <ScopedAuditForm query={query} error={error} /> : <>
        <form action={proofReportApi} method="post">
          <div className="proof-report-form">
            <div><label htmlFor="report-wallet">Base wallet</label><div className="search-field">
              <input id="report-wallet" name="wallet" defaultValue={typeof query.wallet === "string" ? query.wallet : ""}
                required autoComplete="off" spellCheck={false} placeholder="0x…" />
            </div></div>
            <div><label htmlFor="report-source">Evidence source</label>
              <select id="report-source" name="source" defaultValue={!liveScans || query.source === "audit" ? "audit" : "live"}>
                {liveScans && <option value="live">Finalized Base scan</option>}<option value="audit">Reviewed audit sample</option>
              </select>
            </div>
            {liveScans && <><div><label htmlFor="report-from">From block (live only)</label><div className="search-field">
              <input id="report-from" name="from" defaultValue={field(query.from, 14)} maxLength={14} inputMode="numeric" />
            </div></div>
            <div><label htmlFor="report-to">To block (live only)</label><div className="search-field">
              <input id="report-to" name="to" defaultValue={field(query.to, 14)} maxLength={14} inputMode="numeric" />
            </div></div></>}
            {identityPublication && liveScans && <div><label htmlFor="report-agent-id">ERC-8004 ID (optional)</label><div className="search-field">
              <input id="report-agent-id" name="agentId" defaultValue={field(query.agentId, 78)} maxLength={78} inputMode="numeric" />
            </div></div>}
          </div>
          {identityPublication && <label className="proof-report-checkbox"><input type="checkbox" name="includeIdentity" /> Include the local wallet verification record and public profile claim</label>}
          <p>The report is readable by anyone with its link.{liveScans && " A live scan defaults to the latest 2,000 finalized blocks and may return partial evidence."}</p>
          <button type="submit" className="primary agent-profile-verify">Create report</button>
        </form>
        {error && <p className="identity-message" role="alert">{error}</p>}
        <p><Link className="text-link" href={{ pathname: proofReportPath, query: { wallet: proofSampleWallet, source: "audit" } }}>
          Use the reviewed MSTRc and SNDKc wallet →
        </Link></p>
      </>}
    </section>
  </div>;
}
