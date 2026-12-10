import Link from "next/link";
import { formatUnits } from "viem";
import { RegistryStatus } from "@/components/agent-profile-evidence";
import { proofReportApi, type ProofReport } from "@/lib/proof-reports/report";

const explorer = "https://basescan.org";
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 2 });
const number = new Intl.NumberFormat("en-US");

function TxLink({ hash }: { hash: string }) {
  return <a className="identity-link" href={`${explorer}/tx/${hash}#eventlog`}
    aria-label={`View transaction ${hash} on BaseScan`}>{hash.slice(0, 12)}…{hash.slice(-6)} ↗</a>;
}

function timestampLabel(timestamp: string | null) {
  if (timestamp === null || Number(timestamp) > 253402300799) return "Unavailable";
  return new Date(Number(timestamp) * 1000).toISOString();
}

export function ProofReportView({ envelope }: { envelope: ProofReport }) {
  const { contentHash, report } = envelope;
  const { snapshot, identity, coverage, performance } = report;
  const scope = coverage.scope;
  const usdc = (raw: string) => formatUnits(BigInt(raw), performance.settlementToken.decimals);
  const lookup = new Map(report.observations.map(row => [`${row.hash}:${row.logIndex}`, row]));
  return <div className="stack">
    <header className="profile-heading">
      <h1>Wallet Proof Report</h1>
      <p className="agent-profile-address"><a className="identity-link" href={`${explorer}/address/${report.wallet}`}>{report.wallet}</a></p>
      <div className="profile-tags"><span className="tag">Historical snapshot</span>
        <span className="tag muted">{scope.source === "audit" ? "Reviewed audit sample" : "Finalized Base scan"}</span></div>
      <div className="discovery-choices">
        <a className="primary" href={`${proofReportApi}/${contentHash}`}>Download JSON</a>
        <Link className="text-link" prefetch={false} href={{ pathname: "/agents/profile", query: { wallet: report.wallet } }}>Open current wallet profile →</Link>
      </div>
    </header>
    <section className="panel standalone identity-panel agent-profile-panel" aria-labelledby="proof-snapshot">
      <h2 id="proof-snapshot">Snapshot and verification</h2>
      <dl>
        <dt>Report version</dt><dd>{report.version} · Base Mainnet ({report.chainId})</dd>
        <dt>Generated</dt><dd><time dateTime={snapshot.generatedAt}>{snapshot.generatedAt}</time></dd>
        <dt>Latest observed block</dt><dd>{snapshot.latestObservedBlock ?? "No observations"}</dd>
        <dt>Latest available observation time</dt><dd>{timestampLabel(snapshot.latestObservedTimestamp)}</dd>
        <dt>Content SHA-256</dt><dd><code>{contentHash}</code></dd>
      </dl>
      <p>Share this page’s URL or send the JSON with its content hash. The hash checks document integrity. Independent on-chain verification requires a separate replay.</p>
    </section>
    {identity && <section className="panel standalone identity-panel agent-profile-panel" aria-labelledby="proof-identity">
      <h2 id="proof-identity">Identity at report generation</h2>
      <p>{identity.ownership.status === "verified" ?
        `Historical wallet-control record · ${identity.ownership.evidence.method.toUpperCase()} · ${identity.ownership.evidence.verifiedAt}` :
        `Local wallet-control record ${identity.ownership.status}.`}</p>
      {identity.ownership.status === "verified" && identity.ownership.evidence.block !== null &&
        <p>Verification block {identity.ownership.evidence.block}</p>}
      {identity.claim && <dl><dt>Self-described agent claim</dt><dd>{identity.claim.name}</dd>
        <dt>Claim description</dt><dd>{identity.claim.description || "None provided"}</dd>
        <dt>Claimed ERC-8004 ID</dt><dd>{identity.claim.agentId ?? "None provided"}</dd>
        <dt>Published</dt><dd>{identity.claim.claimedAt}</dd></dl>}
      <RegistryStatus registry={identity.registry} />
    </section>}
    <div className="performance-details">
      <section className="panel standalone identity-panel agent-profile-panel" aria-labelledby="proof-performance">
        <h2 id="proof-performance">Observable performance</h2>
        <dl>
          <dt>Verified BUYs / SELLs</dt><dd>{performance.buys} / {performance.sells}</dd>
          <dt>Gross verified settlement</dt><dd>{usdc(performance.grossUsdcRaw)} USDC</dd>
          <dt>Active blocks</dt><dd>{performance.activeBlocks}</dd>
          <dt>Unclassified ratio</dt><dd>{performance.unclassifiedRatio === null ? "Unavailable" : percent.format(performance.unclassifiedRatio)}</dd>
          <dt>Realized PnL</dt><dd>{performance.realizedPnl}</dd>
        </dl>
        {performance.assets.length > 0 && <ul className="performance-days">{performance.assets.map(asset =>
          <li key={asset.address}><span>{asset.symbol}</span><span>{usdc(asset.grossUsdc)} USDC · {percent.format(asset.volumeShareBasisPoints / 10_000)}</span></li>)}</ul>}
      </section>
      <section className="panel standalone identity-panel agent-profile-panel" aria-labelledby="proof-coverage">
        <h2 id="proof-coverage">Coverage</h2>
        {scope.source === "audit" ? <>
          {scope.selection && <dl>
            <dt>Selected asset</dt><dd>{scope.selection.asset.symbol}</dd>
            <dt>Selected blocks</dt><dd>{number.format(BigInt(scope.selection.from))}
              {scope.selection.from !== scope.selection.to && <>–{number.format(BigInt(scope.selection.to))}</>}</dd>
          </dl>}
          <p>Reviewed transaction sample. Continuous block coverage is unavailable.</p>
        </> : <dl>
          <dt>Requested finalized blocks</dt><dd>{scope.from}–{scope.to}</dd>
          <dt>Finalized head at first scan</dt><dd>{scope.finalizedHead}</dd>
          <dt>Fully traversed blocks</dt><dd>{coverage.fullyTraversedBlocks} of {coverage.requestedBlocks}</dd>
          <dt>Traversal</dt><dd>{coverage.traversalComplete ? "Returned pages traversed" : `Partial · ${scope.stop ?? "incomplete"}`}</dd>
          <dt>Discarded provider log entries</dt><dd>{coverage.discardedLogs}</dd>
        </dl>}
        <p>{coverage.receiptConfirmed} of {coverage.observedTransactions} observed transactions receipt confirmed.
          {" "}{coverage.transferOnly} transfer-only and {coverage.unclassified} unclassified.</p>
      </section>
    </div>
    {scope.source === "live" && <section className="panel" aria-labelledby="proof-windows">
      <div className="section-head"><h2 id="proof-windows">Scanned windows</h2></div>
      <div className="table-scroll" role="region" aria-labelledby="proof-windows" tabIndex={0}><table>
        <thead><tr><th scope="col">Inclusive blocks</th><th scope="col">Analyzed logs</th><th scope="col">Matching logs</th><th scope="col">Discarded</th></tr></thead>
        <tbody>{scope.windows.map(window => <tr key={window.to}><td>{window.from}–{window.to}</td>
          <td>{window.analyzedLogs}</td><td>{window.matchingLogs}</td><td>{window.discardedLogs}</td></tr>)}</tbody>
      </table></div>
    </section>}
    <section className="panel" aria-labelledby="proof-trades">
      <div className="section-head"><h2 id="proof-trades">Verified trades and settlement</h2></div>
      {report.verifiedTrades.length ? <div className="table-scroll" role="region" aria-labelledby="proof-trades" tabIndex={0}><table>
        <thead><tr>{["Side", "Asset", "Raw B20 units", "Settlement", "Block", "Receipt and log indices"].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{report.verifiedTrades.map(ref => {
          const row = lookup.get(`${ref.hash}:${ref.logIndex}`);
          if (!row?.settlement) return null;
          return <tr key={ref.hash}><td>{row.classification.toUpperCase()}</td><td>{row.asset.symbol}</td><td>{row.stockRaw}</td>
            <td>{usdc(row.settlement.raw)} USDC</td><td>{row.block}</td><td><TxLink hash={row.hash} />
            <span className="performance-logs">B20 {row.logIndex} · USDC {row.settlement.logIndex} · Swap {row.settlement.swapLogIndex}</span></td></tr>;
        })}</tbody>
      </table></div> : <p className="empty">No verified BUY or SELL in this evidence scope.</p>}
    </section>
    <section className="panel standalone identity-panel agent-profile-panel" aria-labelledby="proof-unclassified">
      <h2 id="proof-unclassified">Unclassified transactions</h2>
      {report.unclassified.length ? <ul className="performance-unresolved">{report.unclassified.map(row =>
        <li key={row.hash}><TxLink hash={row.hash} /> · Block {row.block}{row.reasons.map(reason => <p key={reason}>{reason}</p>)}</li>)}</ul> :
        <p>No unclassified transactions in this evidence scope.</p>}
    </section>
    <section className="panel standalone identity-panel agent-profile-panel" aria-labelledby="proof-limits">
      <h2 id="proof-limits">Verification limitations</h2>
      <ul className="proof-report-limits">{report.limitations.map(limit => <li key={limit}>{limit}</li>)}</ul>
    </section>
  </div>;
}
