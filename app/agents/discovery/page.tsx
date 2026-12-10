import type { Metadata } from "next";
import Link from "next/link";
import { Search } from "lucide-react";
import data from "@/data/base-discovery.json";
import { activityLabel, discoveryStats, pageDiscovery, type DiscoveryRow, type Snapshot } from "@/lib/discovery/model";

export const metadata: Metadata = { title: "Base Agent Discovery" };

const path = "/agents/discovery";
const explorer = "https://basescan.org";
const snapshots = (data as Snapshot[]).toSorted((a, b) => b.to - a.to);
const number = new Intl.NumberFormat("en-US");

function Candidate({ row, snapshot }: { row: DiscoveryRow; snapshot: Snapshot }) {
  const verified = row.activity.filter(event => event.status === "buy" || event.status === "sell").length;
  const unclassified = row.activity.filter(event => event.status === "unclassified").length;
  const canScan = row.resolution === "registered";
  return <li className="panel standalone discovery-candidate">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3><Link className="identity-link" prefetch={false} href={`/agents/identity?id=${row.id}`}>Agent {row.id}</Link></h3>
      <a className="text-link" href={`${explorer}/tx/${row.event.hash}#eventlog`}>{row.event.source === "registration" ? "Registration event" : "Wallet metadata event"} ↗</a>
    </div>
    <dl>
      <dt>Registered wallet</dt><dd>{row.wallet ? <a className="identity-link" href={`${explorer}/address/${row.wallet}`}>{row.wallet}</a> : row.resolution === "unset" ? "Unset at snapshot block" : "Unavailable at snapshot block"}</dd>
      <dt>Observed B20 activity</dt><dd>{canScan ? activityLabel(row.activity.length, snapshot.transferBlocks) : "No registered wallet available to match"}</dd>
      <dt>Verified trades</dt><dd>{canScan && snapshot.transferBlocks > 0 ? verified : "—"}</dd>
      <dt>Unclassified transactions</dt><dd>{canScan && snapshot.transferBlocks > 0 ? unclassified : "—"}</dd>
    </dl>
    {row.activity.length > 0 && <details className="trade-inspector">
      <summary>Observed transactions</summary>
      <ul>{row.activity.map(event => <li key={event.hash}>
        <a className="identity-link" href={`${explorer}/tx/${event.hash}#eventlog`}>{event.asset} · {event.hash.slice(0, 12)}…</a>
        {" · "}{event.status === "buy" ? "Verified BUY" : event.status === "sell" ? "Verified SELL" : event.status === "transfer" ? "Transfer only" : "Unclassified"}
        {row.wallet && <> · <Link className="text-link" prefetch={false} href={{ pathname: "/trade-proofs/onchain",
          query: { id: row.id, wallet: row.wallet, from: event.block, to: event.block },
        }}>Inspect evidence</Link></>}
      </li>)}</ul>
    </details>}
  </li>;
}

export default async function DiscoveryPage({ searchParams }: { searchParams: Promise<{ window?: string; page?: string; view?: string }> }) {
  const { window, page, view } = await searchParams;
  const snapshot = snapshots.find(entry => String(entry.to) === window) ?? snapshots[0];
  const activityOnly = view === "activity";
  const stats = discoveryStats(snapshot.rows);
  const listing = pageDiscovery(snapshot.rows, page, activityOnly);
  const totalBlocks = snapshot.to - snapshot.from + 1;
  const hasGaps = snapshot.gaps.length > 0 || snapshot.rows.length < snapshot.allDiscovered || snapshot.rows.some(row => row.resolution === "unavailable");
  const href = (window: number, view: string, page: number = 1) => ({ pathname: path, query: { window, view, page } });

  return <div className="page-body">
    <Link className="back-link" href="/agents">‹ &nbsp; Agent Registry</Link>
    <div className="page-heading"><h1>Base Agent Discovery</h1>
      <p>Read-only snapshots of ERC-8004 identity events and B20 wallet observations on Base Mainnet.</p>
    </div>
    <section className="panel standalone identity-panel discovery-panel" aria-label="Discovery scan coverage">
      <h2 className="flex items-center gap-2"><Search size={20} aria-hidden /> Scan coverage</h2>
      <nav className="discovery-choices" aria-label="Discovery scan windows">{snapshots.map(entry =>
        <Link key={entry.to} className="text-link" aria-current={entry.to === snapshot.to ? "page" : undefined}
          href={href(entry.to, activityOnly ? "activity" : "all")}>{number.format(entry.from)}–{number.format(entry.to)}</Link>
      )}</nav>
      <dl>
        <dt>Finalized range</dt><dd>{number.format(snapshot.from)}–<a className="identity-link" href={`${explorer}/block/${snapshot.to}`}>{number.format(snapshot.to)}</a> · {hasGaps ? "Partial snapshot" : "All requested windows returned"}</dd>
        <dt>Returned block coverage</dt><dd>Registrations {number.format(snapshot.registrationBlocks)} / {number.format(totalBlocks)} · Wallet events {number.format(snapshot.walletEventBlocks)} / {number.format(totalBlocks)} · B20 transfers {number.format(snapshot.transferBlocks)} / {number.format(totalBlocks)}</dd>
        <dt>Identities examined</dt><dd>{number.format(snapshot.rows.length)} of {number.format(snapshot.allDiscovered)} discovered</dd>
        <dt>Distinct registered wallets</dt><dd>{number.format(stats.wallets)} · {number.format(stats.active)} with observed B20 activity</dd>
        <dt>Wallet transactions</dt><dd>{number.format(stats.transactions)} observed · {number.format(stats.verified)} verified BUY or SELL · {number.format(stats.unclassified)} unclassified</dd>
        <dt>Market B20 transfer logs</dt><dd>{number.format(snapshot.transferLogs)} across ten verified token contracts in returned windows</dd>
        <dt>Snapshot recorded</dt><dd>{snapshot.observedAt}</dd>
      </dl>
      {snapshot.gaps.length > 0 && <details className="trade-inspector"><summary>Show missing query windows</summary><ul>
        {snapshot.gaps.map(gap => <li key={gap.from}>{gap.from}–{gap.to} · {gap.missing.join(", ")}</li>)}
      </ul></details>}
      <p>Counts apply to this event-derived cohort and these returned blocks. A zero count leaves activity outside the scan unknown. RPC providers can omit logs.</p>
      <p>Wallet links reflect the registered address at the snapshot block. Transaction observations and verified trades are qualified separately. Autonomous AI execution is unverified.</p>
    </section>
    <section className="discovery-results" aria-label="Discovered Base identities">
      <div className="section-head">
        <h2>Candidate identities</h2>
        <nav className="discovery-choices" aria-label="Candidate filters">
          <Link className="text-link" aria-current={!activityOnly ? "page" : undefined} href={href(snapshot.to, "all")}>All discovered</Link>
          <Link className="text-link" aria-current={activityOnly ? "page" : undefined} href={href(snapshot.to, "activity")}>With observed activity</Link>
        </nav>
      </div>
      {listing.rows.length ? <ul className="discovery-grid">{listing.rows.map(row => <Candidate key={row.id} row={row} snapshot={snapshot} />)}</ul> :
        <p className="empty">No candidate wallet activity was observed in this snapshot.</p>}
      {listing.lastPage > 1 && <nav className="discovery-choices discovery-pagination" aria-label="Candidate pages">
        {listing.currentPage > 1 && <Link className="text-link" href={href(snapshot.to, activityOnly ? "activity" : "all", listing.currentPage - 1)}>← Previous</Link>}
        <span>Page {listing.currentPage} of {listing.lastPage}</span>
        {listing.currentPage < listing.lastPage && <Link className="text-link" href={href(snapshot.to, activityOnly ? "activity" : "all", listing.currentPage + 1)}>Next →</Link>}
      </nav>}
    </section>
  </div>;
}
