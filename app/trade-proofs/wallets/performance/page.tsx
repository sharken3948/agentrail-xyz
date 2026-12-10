import { withPageEvidence } from "@/lib/storage/page-evidence";
import type { Metadata } from "next";
import Link from "next/link";
import { WalletPerformanceResults } from "@/components/wallet-performance";
import { lookupAuditedPerformance } from "@/lib/performance/audit";
import { lookupWalletPerformance, maxPerformanceBlocks, performanceBounds } from "@/lib/performance/server";
import { parseBaseAddress } from "@/lib/wallets/model";
import { deployment } from "@/lib/storage/runtime";

export const metadata: Metadata = { title: "Wallet Performance" };
const path = "/trade-proofs/wallets/performance";
const rangeLabel = maxPerformanceBlocks.toLocaleString("en-US");
const field = (value: unknown, length: number) => typeof value === "string" ? value.slice(0, length) : "";
type Query = Partial<Record<"wallet" | "from" | "to" | "source", string | string[]>>;

const examples = [
  { wallet: "0x03a76CD88814C9fcF57d12D7C1c0E2969E613e31", label: "MSTRc BUY and SNDKc SELL" },
  { wallet: "0x7bAa0a1c05EeAfa8fF2E5A0dd693CB9eF81e3596", label: "Two MSTRc BUYs" },
  { wallet: "0xF535DE8094b96da845C0f10D34758f09466b75Be", label: "Verified fill and unclassified activity" },
];

const unavailableMessages = {
  deadline: "The scan timed out before returning usable evidence.",
  upstream: "Base Mainnet RPC is unavailable. Scan coverage is unknown.",
  limited: "Base Mainnet RPC limited the query. Try again shortly or narrow the range.",
  dense: "The window exceeded the RPC log limit. Try a narrower range.",
  "window-changed": "The provider's log set changed. Restart the scan.",
  "page-limit": "The scan reached its page limit before returning usable evidence.",
};

export default async function WalletPerformancePage({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  const wallet = parseBaseAddress(query.wallet);
  const auditMode = query.source === "audit";
  const bounds = performanceBounds(query.from, query.to);
  const { liveScans, reportGeneration } = deployment.features;
  const current = liveScans && wallet && bounds && !auditMode && query.source === undefined ?
    await withPageEvidence(() => lookupWalletPerformance(wallet, bounds), { status: "unavailable", reason: "upstream" } as const) : null;
  const audit = wallet && auditMode ? lookupAuditedPerformance(wallet) : null;
  const report = current?.status === "ready" ? current.report : audit;
  const error = query.wallet !== undefined && !wallet ? "Enter a valid nonzero Base address." :
    query.source !== undefined && !auditMode ? "Choose a wallet scan or a reviewed audit sample." :
    auditMode && !audit ? "This wallet has no reviewed audit sample." :
    !auditMode && wallet && !bounds ? `Enter both block bounds within a range of ${rangeLabel} blocks, or leave both blank.` :
    current?.status === "invalid-range" ? `Use an end block at or below finalized Base block ${current.head}.` :
    current?.status === "unavailable" ? unavailableMessages[current.reason] : null;

  return <div className="page-body">
    <Link className="back-link" href="/trade-proofs/wallets">‹ &nbsp; Base Wallet Evidence</Link>
    <div className="page-heading">
      <h1>Wallet Performance</h1>
      <p>{liveScans ? "Analyze verified B20 trading activity and evidence coverage for any Base wallet." : "Analyze verified B20 trading activity in the reviewed audit samples."}</p>
    </div>
    <section className="panel standalone identity-panel b20-panel" aria-labelledby="performance-search">
      <h2 id="performance-search">Analyze a wallet</h2>
      {liveScans ? <><form className="b20-form wallet-form" action={path}>
        <div><label htmlFor="performance-wallet">Base address</label><div className="search-field">
          <input id="performance-wallet" name="wallet" defaultValue={field(query.wallet, 42)} maxLength={42} placeholder="0x…" autoComplete="off" spellCheck={false} required />
        </div></div>
        <div><label htmlFor="performance-from">From block</label><div className="search-field">
          <input id="performance-from" name="from" defaultValue={field(query.from, 14)} inputMode="numeric" maxLength={14} />
        </div></div>
        <div><label htmlFor="performance-to">To block</label><div className="search-field">
          <input id="performance-to" name="to" defaultValue={field(query.to, 14)} inputMode="numeric" maxLength={14} />
        </div></div>
        <button className="primary" type="submit">Analyze wallet</button>
      </form>
      <p>Leave both bounds blank for the latest {rangeLabel} finalized blocks. A dense range may return a partial scan.</p></> :
        <p>Live wallet scans are unavailable. Choose a reviewed sample below.</p>}
      {error && <p className="identity-message" role="alert">{error}</p>}
    </section>
    <div className="performance-examples" aria-label="Reviewed wallet examples">
      <span>Reviewed audit samples</span>
      {examples.map(example => <Link key={example.wallet} className="text-link" prefetch={false}
        aria-current={audit?.wallet === example.wallet ? "page" : undefined}
        href={{ pathname: path, query: { wallet: example.wallet, source: "audit" } }}>{example.label} →</Link>)}
    </div>
    {report && <WalletPerformanceResults report={report} reportsEnabled={reportGeneration} />}
    {wallet && <Link className="text-link wallet-catalog-link" prefetch={false}
      href={{ pathname: "/agents/profile", query: { wallet, source: audit ? "audit" : undefined } }}>Open wallet profile →</Link>}
    {wallet && report && reportGeneration && <Link className="text-link identity-evidence-link" prefetch={false}
      href={{ pathname: "/proof-reports", query: { wallet, source: report.scope.source,
        from: report.scope.source === "live" ? String(report.scope.from) : undefined,
        to: report.scope.source === "live" ? String(report.scope.to) : undefined } }}>
        {report.scope.source === "audit" ? "Create wallet-wide audit report" : "Create a proof report"} →
      </Link>}
  </div>;
}
