import { withPageEvidence } from "@/lib/storage/page-evidence";
import type { Metadata } from "next";
import Link from "next/link";
import { Search } from "lucide-react";
import { B20Evidence } from "@/components/b20-evidence";
import { WalletSearch } from "@/components/search";
import data from "@/data/base-wallets.json";
import audit from "@/data/routed-wallet-audit.json";
import { defaultRange, maxRange, scanWindow } from "@/lib/b20/evidence";
import { auditCounts, baseAddressError, isRepeat, isWalletCandidate, roleLabels, type WalletAuditRow, type WalletSnapshot } from "@/lib/wallets/model";
import { lookupWallet } from "@/lib/wallets/server";
import { deployment } from "@/lib/storage/runtime";
import { auditedWallets } from "@/lib/performance/audit";

export const metadata: Metadata = { title: "Base Wallet Evidence" };
const path = "/trade-proofs/wallets";
const explorer = "https://basescan.org";
const snapshot = data as WalletSnapshot;
const receiptAudit = auditCounts(audit.replay as WalletAuditRow[]);
const number = new Intl.NumberFormat("en-US");
const perPage = 15;
const auditWallets = new Set(auditedWallets.map(wallet => wallet.toLowerCase()));
const field = (value: unknown, limit: number) => typeof value === "string" ? value.slice(0, limit) : "";
type Query = Partial<Record<"wallet" | "from" | "to" | "end" | "offset" | "windowFingerprint" | "view" | "page", string | string[]>>;

function WalletCatalog({ query }: { query: Query }) {
  const wallets = snapshot.rows.filter(row => isWalletCandidate(row.role));
  const repeatWallets = wallets.filter(isRepeat);
  const view = query.view === "participants" || query.view === "wallets" ? query.view : "repeat";
  const rows = view === "participants" ? snapshot.rows : view === "wallets" ? wallets : repeatWallets;
  const pages = Math.max(1, Math.ceil(rows.length / perPage));
  const page = Math.min(pages, Math.max(1, Number(field(query.page, 6).match(/^[1-9][0-9]*$/)?.[0] ?? 1)));
  const href = (nextView: string, nextPage: number = 1) => ({ pathname: path, query: { view: nextView, page: nextPage } });
  const reviewed = snapshot.rows.filter(row => row.role.kind !== "unreviewed").length;
  return <section className="discovery-results" aria-label="Base wallet discovery">
    <div className="panel standalone identity-panel discovery-panel">
      <h2>Wallet discovery coverage</h2>
      <dl>
        <dt>Finalized Base periods</dt><dd>{snapshot.periods.map(period => <p key={period.from}>
          {number.format(period.from)}–<a className="identity-link" href={`${explorer}/block/${period.to}`}>{number.format(period.to)}</a>
          {" · "}{number.format(period.returnedBlocks)} of {number.format(period.expectedBlocks)} blocks returned
        </p>)}</dd>
        <dt>Observed addresses</dt><dd>{number.format(snapshot.participants)} across {number.format(snapshot.transactionHashes)} distinct transaction hashes</dd>
        <dt>Repeat participants</dt><dd>{number.format(snapshot.repeatParticipants)} with at least three transactions across two periods</dd>
        <dt>Address roles reviewed</dt><dd>{number.format(reviewed)} · {number.format(wallets.length)} wallet candidates · {number.format(repeatWallets.length)} repeat wallet candidates</dd>
        <dt>Sampled receipt evidence</dt><dd>{receiptAudit.confirmed} of {receiptAudit.sampled} sampled wallet transactions receipt-confirmed · {receiptAudit.verified} verified BUY or SELL</dd>
      </dl>
      <p>Discovery counts transfer endpoints, including protocol contracts. Repeat activity leaves transaction intent and autonomous AI initiation unverified. Unreviewed addresses have no assigned role.</p>
    </div>
    <div className="section-head">
      <h2>Observed participants</h2>
      <nav className="discovery-choices" aria-label="Wallet discovery filters">
        <Link className="text-link" aria-current={view === "repeat" ? "page" : undefined} href={href("repeat")}>Repeat wallet candidates</Link>
        <Link className="text-link" aria-current={view === "wallets" ? "page" : undefined} href={href("wallets")}>All reviewed wallets</Link>
        <Link className="text-link" aria-current={view === "participants" ? "page" : undefined} href={href("participants")}>All observed addresses</Link>
      </nav>
    </div>
    {rows.length === 0 && <p className="empty">No wallet candidates with repeat activity were verified in the reviewed subset.</p>}
    <ul className="discovery-grid">{rows.slice((page - 1) * perPage, page * perPage).map(row => <li className="panel standalone discovery-candidate wallet-candidate" key={row.address}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3>{deployment.features.liveScans
          ? <Link className="identity-link" prefetch={false} href={{ pathname: path, query: { wallet: row.address, from: row.examples[0].block, to: row.examples[0].block } }}>{row.address}</Link>
          : <a className="identity-link" href={`${explorer}/address/${row.address}`}>{row.address}</a>}</h3>
        <span className="tag muted">{roleLabels[row.role.kind]}</span>
      </div>
      <p>{number.format(row.transactions)} distinct transactions in {row.periods} sampled {row.periods === 1 ? "period" : "periods"} · {row.assets.join(", ")}</p>
      <p>{row.role.basis} {row.role.block && <>Block {number.format(row.role.block)}. </>}{row.role.href && <a className="identity-link" href={row.role.href}>Role evidence ↗</a>}</p>
      <div className="discovery-choices">{deployment.features.liveScans
        ? row.examples.map(example => <Link className="text-link" key={example.hash} prefetch={false} href={{ pathname: path, query: { wallet: row.address, from: example.block, to: example.block } }}>Inspect block {number.format(example.block)} →</Link>)
        : auditWallets.has(row.address.toLowerCase()) && <Link className="text-link" href={{ pathname: "/trade-proofs/wallets/performance",
          query: { wallet: row.address, source: "audit" } }}>Reviewed audit sample →</Link>}</div>
    </li>)}</ul>
    {pages > 1 && <nav className="discovery-choices discovery-pagination" aria-label="Wallet result pages">
      {page > 1 && <Link className="text-link" href={href(view, page - 1)}>← Previous</Link>}
      <span>Page {page} of {pages}</span>
      {page < pages && <Link className="text-link" href={href(view, page + 1)}>Next →</Link>}
    </nav>}
  </section>;
}

export default async function WalletEvidencePage({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  const params = { ...query, from: query.from === "" ? undefined : query.from, to: query.to === "" ? undefined : query.to };
  const submittedWallet = typeof query.wallet === "string" ? query.wallet.trim() : query.wallet;
  const liveScans = deployment.features.liveScans;
  const result = !liveScans || submittedWallet === undefined ? null :
    await withPageEvidence(() => lookupWallet(submittedWallet, params), { status: "unavailable" } as const);
  const role = result?.status === "ready" ? snapshot.rows.find(row => row.address.toLowerCase() === result.address.toLowerCase())?.role : undefined;

  return <div className="page-body">
    <Link className="back-link" href="/trade-proofs">‹ &nbsp; Trade Proofs</Link>
    <div className="page-heading"><h1>Base Wallet Evidence</h1>
      <p>{liveScans ? "Find finalized B20 transfer and receipt evidence for a Base address." : "Explore reviewed B20 wallet activity and discovery coverage."}</p>
      <nav className="discovery-choices" aria-label="Wallet tools">
        <Link className="text-link" href="/proof-reports">Proof reports →</Link>
        <Link className="text-link" href="/trade-proofs/reconciliation-api">B20 Reconciliation API →</Link>
        <Link className="text-link" prefetch={false} href={{ pathname: "/trade-proofs/wallets/performance",
          query: result?.status === "ready" ? { wallet: result.address } : undefined }}>Wallet performance →</Link>
      </nav>
    </div>
    {liveScans ? <section className="panel standalone identity-panel b20-panel" aria-label="Base wallet evidence search">
      <h2 className="flex items-center gap-2"><Search size={22} aria-hidden /> Address lookup</h2>
      <WalletSearch key={JSON.stringify([query.wallet, query.from, query.to])} withBounds
        wallet={typeof query.wallet === "string" ? query.wallet : ""} from={typeof query.from === "string" ? query.from : ""}
        to={typeof query.to === "string" ? query.to : ""} initialError={result?.status === "invalid"
          ? baseAddressError(typeof query.wallet === "string" ? query.wallet : "") ?? "Submit a single Base wallet address." : null} />
      <p>Leave both bounds blank for {number.format(defaultRange)} recent finalized blocks. Custom ranges allow up to {number.format(maxRange)} blocks in windows of {number.format(scanWindow)}. This lookup shows public activity. Wallet control and agent identity require separate evidence.</p>
      {result?.status === "unavailable" && <p className="identity-message" role="alert">Base Mainnet RPC is unavailable. Coverage is unknown. Submit the same address to retry.</p>}
      {result?.status === "ready" && <section className="b20-results" aria-label="Address scan results">
        <h2>Finalized Base scan</h2>
        <p className="b20-summary"><a className="identity-link" href={`${explorer}/address/${result.address}`}>{result.address}</a> {role && <>· {roleLabels[role.kind]} in discovery snapshot</>}</p>
        <B20Evidence evidence={result.evidence} pathname={path} subject={{ wallet: result.address }} />
      </section>}
    </section> : <section className="panel standalone">
      <h2>Reviewed historical evidence</h2>
      <p>Live wallet scans are unavailable. Open Wallet Performance for reviewed audit samples.</p>
    </section>}
    {!result && <WalletCatalog query={query} />}
    {result && <Link className="text-link wallet-catalog-link" href={path}>View discovery coverage and candidates →</Link>}
  </div>;
}
