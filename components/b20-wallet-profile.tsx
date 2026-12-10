import { WalletAddressLink } from "@/components/ui";
import type { WalletRecord } from "@/lib/performance/snapshot";
import type { ReactNode } from "react";

export const b20WalletPath = "/wallets";
export const identityLabel = {
  VERIFIED: "Historically verified",
  CANDIDATE_UNVERIFIED: "Candidate unverified",
  DISCOVERY_UNRESOLVED: "Discovery unresolved",
} as const;

const numbers = new Intl.NumberFormat("en-US");
const usdc = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const utc = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "medium", timeZone: "UTC" });

export const formatUSDC = (micro: number) => usdc.format(micro / 1_000_000);
export function UtcTime({ time }: { time: number }) {
  const date = new Date(time * 1000);
  return <time dateTime={date.toISOString()}>{utc.format(date)} UTC</time>;
}

function TxEvidence({ hash }: { hash: string }) {
  return <a className="text-link" href={`https://basescan.org/tx/${hash}`} aria-label={`BaseScan transaction ${hash}`}>
    {hash.slice(0, 10)}…{hash.slice(-6)} ↗
  </a>;
}

export function WalletPerformanceProfile({ result, children }: { result: WalletRecord; children?: ReactNode }) {
  const { wallet, performance, activity: [transfers, block, timestamp] } = result;

  return <div className="stack">
    <section className="panel standalone identity-panel" aria-labelledby="wallet-profile-title">
      <h2 id="wallet-profile-title">Wallet profile</h2>
      <p><WalletAddressLink address={wallet} /></p>
      <p><span className={`status ${performance ? "status-wallet-verified" : "status-pending"}`}>{identityLabel[result.status]}</span></p>
      {!performance && <p>{result.status === "CANDIDATE_UNVERIFIED"
        ? "The snapshot found a candidate association. Historical wallet binding has yet to be verified."
        : "ERC-8004 discovery is incomplete. No candidate association was found for this address in the available data."}</p>}
      <dl>
        <dt>B20 transfer records in snapshot</dt><dd>{numbers.format(transfers)}</dd>
        <dt>Last observed B20 transfer</dt><dd><UtcTime time={timestamp} /> · block {numbers.format(block)}</dd>
        {performance && <>
          <dt>Last analyzed transaction</dt><dd><UtcTime time={performance.time} /> · block {numbers.format(performance.block)}</dd>
          <dt>Transactions analyzed</dt><dd>{numbers.format(performance.analyzedTransactions)}</dd>
        </>}
      </dl>
    </section>
    {children}
    {performance ? <>
      <section className="panel standalone identity-panel" aria-labelledby="wallet-metrics-title">
        <h2 id="wallet-metrics-title">Verified trading activity</h2>
        <p>Historical wallet snapshot. Forward refresh and seven-day report totals have their own coverage.</p>
        <dl>
          <dt>Confirmed BUYs</dt><dd>{performance.buys}</dd>
          <dt>Confirmed SELLs</dt><dd>{performance.sells}</dd>
          <dt>Confirmed gross trading volume</dt><dd>{formatUSDC(performance.volume)} USDC</dd>
          <dt>Partial realized PnL before network fees</dt>
          <dd>{performance.realized === null ? "Unavailable" : `${formatUSDC(performance.realized)} USDC`}</dd>
          <dt>Sales with verified FIFO cost basis</dt><dd>{performance.pricedSales} of {performance.sells}</dd>
          <dt>Sales with unknown FIFO basis</dt><dd>{performance.sells - performance.pricedSales}</dd>
          <dt>Wallet-wide PnL</dt><dd>Incomplete history</dd>
          <dt>Unrealized PnL</dt><dd>Unavailable · trusted valuation and complete basis required</dd>
        </dl>
        {performance.realized !== null && <p>The PnL figure covers only the sales with verified FIFO basis shown above.</p>}
        {performance.trades.length > 0 && <div className="table-scroll b20-snapshot-table" tabIndex={0} role="region" aria-label="Verified settlement evidence">
          <table>
            <thead><tr><th scope="col">Side</th><th scope="col">Asset</th><th scope="col">Settled USDC</th><th scope="col">FIFO basis</th><th scope="col">Block</th><th scope="col">Transaction</th></tr></thead>
            <tbody>{performance.trades.map(trade => <tr key={trade.hash}>
              <td>{trade.side}</td><td>{trade.symbol || trade.asset}</td><td>{formatUSDC(trade.usdc)}</td>
              <td>{trade.side === "BUY" ? "Acquisition" : trade.verifiedBasis ? "Verified" : "Incomplete"}</td>
              <td>{numbers.format(trade.block)}</td><td><TxEvidence hash={trade.hash} /></td>
            </tr>)}</tbody>
          </table>
        </div>}
      </section>
      <section className="panel standalone identity-panel" aria-labelledby="wallet-agents-title">
        <h2 id="wallet-agents-title">ERC-8004 identity associations</h2>
        <p>Each ID was historically bound to this wallet at the cited transaction position. Trading metrics are counted once per wallet.</p>
        <div className="table-scroll b20-snapshot-table" tabIndex={0} role="region" aria-label="Historical binding evidence">
          <table>
            <thead><tr><th scope="col">Agent ID</th><th scope="col">Block</th><th scope="col">Transaction index</th><th scope="col">Log index</th><th scope="col">Evidence</th></tr></thead>
            <tbody>{performance.agents.map(agent => <tr key={agent.id}>
              <th scope="row">#{agent.id}</th><td>{numbers.format(agent.block)}</td><td>{agent.transactionIndex}</td><td>{agent.logIndex}</td>
              <td><TxEvidence hash={agent.hash} /></td>
            </tr>)}</tbody>
          </table>
        </div>
      </section>
    </> : <section className="panel standalone identity-panel">
      <h2>Trading activity</h2><p>Trade classification and PnL are unavailable for this wallet in the verified snapshot.</p>
    </section>}
  </div>;
}
