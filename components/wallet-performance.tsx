import { Activity, ArrowDownLeft, ArrowUpRight, CircleHelp } from "lucide-react";
import Link from "next/link";
import { formatEther, formatUnits } from "viem";
import { settlement } from "@/lib/b20/venues";
import type { WalletPerformance } from "@/lib/performance/analytics";
import { auditTradeReportHref } from "@/lib/proof-reports/audit-scope";
import { WalletAddressLink } from "./ui";

const explorer = "https://basescan.org";
const integer = new Intl.NumberFormat("en-US");
const decimal = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const ratio = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 2 });
const usdc = (amount: bigint) => formatUnits(amount, settlement.decimals);
const assetMetricLabels = ["BUYs", "SELLs", "USDC paid", "USDC received", "Gross USDC", "Volume share"];

const stopMessages = {
  "page-limit": "The scan reached its four-page limit.",
  deadline: "The scan reached its time limit.",
  upstream: "Base RPC did not complete the scan.",
  limited: "Base RPC limited the query.",
  dense: "The window exceeded the RPC log limit. Try a narrower range.",
  "window-changed": "The provider's log set changed during pagination. Restart the scan.",
};

function EvidenceLink({ hash }: { hash: string }) {
  return <a className="identity-link" href={`${explorer}/tx/${hash}#eventlog`}
    aria-label={`View transaction ${hash} on BaseScan`}>{hash.slice(0, 10)}…{hash.slice(-6)} ↗</a>;
}

function Coverage({ report }: { report: WalletPerformance }) {
  const { coverage, scope, trades } = report;
  return <section className="panel standalone identity-panel" aria-labelledby="performance-coverage">
    <h2 id="performance-coverage">Evidence completeness</h2>
    {scope.source === "audit" ? <p>Reviewed historical audit sample. Only selected transactions were examined.</p> : <>
      <p>Finalized blocks {integer.format(scope.from)}–{integer.format(scope.to)}.
        {coverage.traversed ? " All returned pages were traversed." : " This report covers a partial scan."}</p>
      {scope.stop && <p>{stopMessages[scope.stop]}</p>}
    </>}
    <p>Provider log completeness is unknown. Counts describe only the evidence returned for this scope.</p>
    <dl className="mobile-key-values">
      {coverage.requestedBlocks !== null && coverage.fullyTraversedBlocks !== null &&
        <><dt>Fully traversed blocks</dt><dd>{integer.format(coverage.fullyTraversedBlocks)} of {integer.format(coverage.requestedBlocks)}</dd></>}
      <dt>Observed B20 transactions</dt><dd>{coverage.observedTransactions}</dd>
      <dt>Receipt confirmed</dt><dd>{coverage.receiptConfirmed} of {coverage.observedTransactions}</dd>
      <dt>Verified trade proofs</dt><dd>{trades.length}</dd>
      <dt>Standalone transfers</dt><dd>{coverage.transferOnly}</dd>
      <dt>Unclassified</dt><dd>{coverage.unclassified}</dd>
      {coverage.discardedLogs !== null && <><dt>Discarded log entries</dt><dd>{coverage.discardedLogs}</dd></>}
      {coverage.conflicts > 0 && <><dt>Conflicting transactions</dt><dd>{coverage.conflicts}</dd></>}
    </dl>
    {report.unresolved.length > 0 && <details className="trade-inspector">
      <summary>Review unclassified transactions</summary>
      <ul className="performance-unresolved">
        {report.unresolved.map(row => <li key={row.hash}><EvidenceLink hash={row.hash} />
          {row.reasons.map(reason => <p key={reason}>{reason}</p>)}</li>)}
      </ul>
    </details>}
  </section>;
}

function AssetBreakdown({ assets }: { assets: WalletPerformance["derived"]["assets"] }) {
  const rows = assets.map(asset => ({
    address: asset.address,
    symbol: asset.symbol,
    values: [asset.buys, asset.sells, usdc(asset.buyUsdc), usdc(asset.sellUsdc), usdc(asset.grossUsdc),
      ratio.format(asset.volumeShareBasisPoints / 10_000)],
  }));
  return <section className="panel performance-assets" aria-labelledby="performance-assets">
    <div className="section-head"><h2 id="performance-assets">Asset breakdown</h2></div>
    <p className="performance-table-caption">Derived exposure measures each asset’s share of verified USDC trading volume. Wallet balances and current exposure require inventory evidence.</p>
    {rows.length ? <>
      <div className="table-scroll" role="region" aria-labelledby="performance-assets" tabIndex={0}>
        <table><thead><tr><th scope="col">Asset</th>{assetMetricLabels.map(label =>
          <th key={label} scope="col">{label}</th>)}</tr></thead>
          <tbody>{rows.map(({ address, symbol, values }) => <tr key={address}>
            <th scope="row"><a className="identity-link" href={`${explorer}/token/${address}`}>{symbol}</a></th>
            {assetMetricLabels.map((label, index) => <td key={label}>{values[index]}</td>)}
          </tr>)}</tbody>
        </table>
      </div>
      <ul className="performance-asset-cards" role="list" aria-labelledby="performance-assets">
        {rows.map(({ address, symbol, values }) => <li className="performance-asset-card" key={address}>
          <h3><a className="identity-link" href={`${explorer}/token/${address}`}>{symbol}</a></h3>
          <dl>{assetMetricLabels.map((label, index) => <div key={label}>
            <dt>{label}</dt><dd>{values[index]}</dd>
          </div>)}</dl>
        </li>)}
      </ul>
    </> : <p className="empty">No verified fills in the observed evidence.</p>}
  </section>;
}

export function WalletPerformanceResults({ report, reportsEnabled }: { report: WalletPerformance; reportsEnabled: boolean }) {
  const { verified, derived, coverage, scope, trades, unavailable } = report;
  const metrics = [
    { title: "Verified BUYs", value: verified.buys, icon: ArrowDownLeft },
    { title: "Verified SELLs", value: verified.sells, icon: ArrowUpRight },
    { title: "Verified volume", value: usdc(verified.grossUsdc), unit: "USDC", icon: Activity },
    { title: "Unclassified ratio", value: derived.unclassifiedRatio === null ? "Unavailable" : ratio.format(derived.unclassifiedRatio), icon: CircleHelp },
  ];
  return <div className="wallet-performance stack">
    <section aria-labelledby="performance-overview">
      <div className="section-head"><h2 id="performance-overview">Performance overview</h2>
        <span className={scope.source === "audit" ? "status status-pending" : "status status-wallet-verified"}>
          {scope.source === "audit" ? "Reviewed audit sample" : "Finalized Base evidence"}
        </span>
      </div>
      <p className="performance-address"><WalletAddressLink address={report.wallet} /></p>
      <div className="metrics">
        {metrics.map(({ title, value, unit, icon: Icon }) => <div className="panel metric" key={title}>
          <Icon size={21} aria-hidden /><div>
            <h3>{title}</h3>
            {unit ? <strong className="metric-amount">
              <span className="metric-number">{value}</span>{" "}<span className="metric-unit">{unit}</span>
            </strong> : <strong>{value}</strong>}
          </div>
        </div>)}
      </div>
      <p className="performance-caption">Volume adds verified BUY and SELL settlement amounts. The derived unclassified ratio uses observed transaction hashes.</p>
    </section>

    <div className="performance-details">
      <section className="panel standalone identity-panel" aria-labelledby="performance-activity">
        <h2 id="performance-activity">Trading activity</h2>
        <p>Derived from the verified fills in this report.</p>
        <dl className="mobile-key-values">
          <dt>Trade-active blocks</dt><dd>{derived.activeBlocks}</dd>
          <dt>Trades per active block</dt><dd>{derived.tradesPerActiveBlock === null ? "Unavailable" : decimal.format(derived.tradesPerActiveBlock)}</dd>
          <dt>Observed trades per 1,000 blocks</dt><dd>{derived.tradesPerThousandBlocks === null ? "Unavailable for this coverage" : decimal.format(derived.tradesPerThousandBlocks)}</dd>
          {derived.firstTradeBlock !== null && derived.lastTradeBlock !== null &&
            <><dt>First and last observed trade blocks</dt><dd>{integer.format(derived.firstTradeBlock)}–{integer.format(derived.lastTradeBlock)}</dd></>}
          <dt>Observed active UTC days</dt><dd>{coverage.datedTrades ? `${derived.activeDays.length} · ${coverage.datedTrades} of ${trades.length} trades dated` : "No verified trade timestamps"}</dd>
        </dl>
        {derived.activeDays.length > 0 && <ul className="performance-days" aria-label="Observed UTC trade periods">
          {derived.activeDays.map(({ day, count }) => <li key={day}><time dateTime={day}>{day}</time><span>{count} {count === 1 ? "trade" : "trades"}</span></li>)}
        </ul>}
      </section>
      <Coverage report={report} />
    </div>

    <AssetBreakdown assets={derived.assets} />

    <div className="performance-details">
      <section className="panel standalone identity-panel" aria-labelledby="performance-costs">
        <h2 id="performance-costs">Transaction costs</h2>
        <p>Receipt-based totals for the verified trade transactions with recorded fees. Bundled transaction fees can include other participants.</p>
        <dl className="mobile-key-values">
          <dt>L2 execution</dt><dd>{verified.executionFees.wei === null ? "Unavailable" :
            `${formatEther(verified.executionFees.wei)} ETH · ${verified.executionFees.count} of ${trades.length} trades`}</dd>
          <dt>L1 data</dt><dd>{verified.l1Fees.wei === null ? "Unavailable" :
            `${formatEther(verified.l1Fees.wei)} ETH · ${verified.l1Fees.count} of ${trades.length} trades`}</dd>
        </dl>
      </section>
      <section className="panel standalone identity-panel" aria-labelledby="performance-risk">
        <h2 id="performance-risk">Risk and uncertainty</h2>
        <dl className="mobile-key-values"><dt>Realized PnL</dt><dd>{unavailable.realizedPnl}</dd></dl>
        <p>Realized PnL requires reconciled opening inventory, acquisition lots, historical multipliers, fees, and settlement. Win rate, ROI, unrealized PnL, and drawdown also remain unavailable.</p>
        <p>Independent log completeness is unknown. Unsupported routes or missing receipts can leave trades unclassified. Audit samples and partial scans can understate activity.</p>
      </section>
    </div>

    <section className="panel" aria-labelledby="performance-fills">
      <div className="section-head"><h2 id="performance-fills">Verified trades</h2></div>
      {trades.length ? <div className="table-scroll" role="region" aria-labelledby="performance-fills" tabIndex={0}>
        <table><thead><tr>{["Side", "Asset", "Raw B20 units", "USDC settlement", "Block", "Receipt evidence"].map(label =>
          <th key={label} scope="col">{label}</th>)}</tr></thead>
          <tbody>{trades.map(trade => <tr key={trade.hash}>
            <td><span className="status status-execution-verified">{trade.classification.toUpperCase()}</span>
              {reportsEnabled && scope.source === "audit" && <Link className="text-link performance-report-link"
                href={auditTradeReportHref(report.wallet, trade)}
                aria-label={`Create scoped report for ${trade.classification.toUpperCase()} ${trade.asset.symbol} at block ${trade.block}`}>
                Create scoped report
              </Link>}
            </td>
            <td>{trade.asset.symbol}</td><td>{String(trade.stockRaw)}</td><td>{usdc(trade.settlement.raw)}</td>
            <td><a className="identity-link" href={`${explorer}/block/${trade.block}`}>{integer.format(trade.block)}</a></td>
            <td><EvidenceLink hash={trade.hash} /> <span className="performance-logs">Logs {trade.logIndex}, {trade.settlement.logIndex}, {trade.settlement.swapLogIndex}</span></td>
          </tr>)}</tbody>
        </table>
      </div> : <p className="empty">No BUY or SELL met the verification criteria.</p>}
    </section>
  </div>;
}
