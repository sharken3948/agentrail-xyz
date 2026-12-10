import { UtcTime } from "@/components/b20-wallet-profile";
import type { Position, WalletAnalysis } from "@/lib/wallet-analysis/report";
import type { PublishedReport } from "@/lib/wallet-refresh/model";

const number = new Intl.NumberFormat("en-US");
const status: Record<Position["inventory_status"], string> = {
  analysis_in_progress: "Movements pending",
  current_unavailable: "Target balance unavailable",
  opening_unavailable: "Opening balance unavailable",
  movements_unverified: "Movement evidence incomplete",
  reconciled_indexed: "Reconciled with indexed movements",
  balance_mismatch: "Balance and movements disagree",
};

function quantity(raw: string, decimals: number) {
  if (!decimals) return number.format(BigInt(raw));
  const digits = raw.padStart(decimals + 1, "0");
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return number.format(BigInt(digits.slice(0, -decimals))) + (fraction ? "." + fraction : "");
}

function usdc(amount: string | null) {
  if (amount === null) return "Unavailable";
  const [part, denominator = "1"] = amount.split("/");
  const raw = BigInt(part), divisor = BigInt(denominator);
  const absolute = raw < BigInt(0) ? -raw : raw;
  return `${absolute % divisor ? "≈ " : ""}${raw < BigInt(0) ? "−" : ""}${quantity(String(absolute / divisor), 6)} USDC`;
}

function Positions({ positions }: { positions: Position[] }) {
  return <div className="table-scroll b20-snapshot-table" tabIndex={0} role="region" aria-label="Seven-day B20 positions">
    <table>
      <thead><tr><th scope="col">Token</th><th scope="col">Balance at target</th>
        <th scope="col">Inventory evidence</th><th scope="col">Units with unknown basis (raw)</th></tr></thead>
      <tbody>{positions.map(row => <tr key={row.token}>
        <th scope="row"><a className="text-link" title={row.token} href={`https://basescan.org/token/${row.token}`}>{row.symbol}</a></th>
        <td>{row.display_raw !== null && row.decimals !== null ? quantity(row.display_raw, row.decimals) :
          row.current_raw !== null ? `${number.format(BigInt(row.current_raw))} raw` : "Unavailable"}</td>
        <td>{status[row.inventory_status]}</td>
        <td>{row.unknown_basis_raw === null ? "Unavailable" : number.format(BigInt(row.unknown_basis_raw))}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export function WalletAnalysisPanel({ report, publication }: {
  report: WalletAnalysis; publication?: Pick<PublishedReport, "source" | "status">;
}) {
  const c = report.coverage;
  const holdings = report.positions.filter(row => row.current_raw !== null && BigInt(row.current_raw) > BigInt(0));
  const incomplete = report.positions.filter(row => !holdings.includes(row) && row.inventory_status !== "reconciled_indexed");
  const unresolved = report.movements?.filter(row => row.status === "unresolved") ?? [];
  return <section className="panel standalone identity-panel" aria-labelledby="wallet-analysis-title">
    <h2 id="wallet-analysis-title">{publication ? "Seven-Day Verified B20 Trading Report" : "Seven-day wallet analysis"}</h2>
    <p>{publication?.status === "fulfilled" ? "Report fulfilled" : publication?.status === "incomplete" ?
      "Incomplete report · verified findings only" : publication?.status === "in_progress" ?
        "Analysis in progress · verified findings so far" : report.stage_status === "finished" ?
          "Report ready" : "Analysis in progress"} · Blocks {number.format(report.from_block)}–
      <a className="text-link" href={`https://basescan.org/block/${report.through_block}`}>{number.format(report.through_block)}</a></p>
    <dl>
      <dt>Period (start exclusive)</dt><dd><UtcTime time={report.start_timestamp} /> to <UtcTime time={report.target_timestamp} /></dd>
      <dt>Last analyzed</dt><dd><UtcTime time={Math.floor(Date.parse(report.analyzed_at) / 1_000)} /></dd>
      <dt>Transfer discovery</dt><dd>{c.discovery === "indexed_terminal" ?
        `Both indexed directions exhausted · ${number.format(c.indexed_transfers ?? 0)} transfers` : "Unavailable"}</dd>
      <dt>Transaction evidence</dt><dd>{c.canonical_receipts} matching canonical receipts · {c.candidates_processed} of {c.candidates ?? "unknown"} candidates processed
        {Boolean(c.evidence_failures) && <> · {c.evidence_failures} with missing or disagreeing evidence</>}</dd>
      <dt>Other movements</dt><dd>{c.direct_transfers} verified direct transfers · {c.unresolved} unresolved transactions</dd>
      <dt>ERC-8004 binding evidence</dt><dd>{c.registry === "known_ids_reconciled" ? "Known IDs reconciled" :
        c.registry === "no_candidate_positions" ? "No candidate positions" : "Unavailable"}</dd>
      <dt>Opening balances verified</dt><dd>{c.opening_available} of {c.catalog_size}</dd>
      <dt>Target balances verified</dt><dd>{c.current_available} of {c.catalog_size}</dd>
      <dt>Inventories reconciled with indexed movements</dt><dd>{c.inventory_reconciled} of {c.catalog_size}</dd>
      <dt>Verified BUYs and SELLs</dt><dd>{report.buys} {report.buys === 1 ? "BUY" : "BUYs"} · {report.sells} {report.sells === 1 ? "SELL" : "SELLs"}</dd>
      <dt>Confirmed settled volume</dt><dd>{usdc(report.volume_usdc_raw)}</dd>
      <dt>Partial realized PnL before network fees</dt><dd>{usdc(report.realized_usdc_raw_exact)} · {report.sales_with_basis} of {report.sells} sales with complete basis</dd>
      <dt>Unrealized PnL</dt><dd>Unavailable · trusted valuation required</dd>
    </dl>
    <p>Evidence covers wallet-scoped indexed transfers, canonical candidate receipts, and available balances. The index may omit transactions, including offsetting activity. This report does not advance the refresh checkpoint.</p>
    {report.trades.length > 0 && <div className="table-scroll b20-snapshot-table" tabIndex={0} role="region" aria-label="Seven-day verified settlements">
      <table>
        <thead><tr><th scope="col">Side</th><th scope="col">Token</th><th scope="col">Settled USDC</th>
          <th scope="col">Realized PnL</th><th scope="col">Receipt</th></tr></thead>
        <tbody>{report.trades.map(trade => <tr key={trade.tx}>
          <th scope="row">{trade.status}</th><td>{trade.symbol}</td><td>{usdc(trade.usdc_raw)}</td>
          <td>{trade.status === "SELL" ? trade.sale_unknown_basis_raw && trade.sale_unknown_basis_raw !== "0" ?
            "Unavailable · unknown FIFO basis" : usdc(trade.realized_usdc_raw_exact) : "Acquisition"}</td>
          <td><a className="text-link" title={trade.tx} href={`https://basescan.org/tx/${trade.tx}`}>
            Block {number.format(trade.block)}
          </a></td>
        </tr>)}</tbody>
      </table>
    </div>}
    <h3>B20 holdings at the pinned target</h3>
    {holdings.length > 0 ? <Positions positions={holdings} /> : <p>No positive holdings in the available target balances.</p>}
    {incomplete.length > 0 && <details><summary>Other incomplete positions ({incomplete.length})</summary>
      <Positions positions={incomplete} />
    </details>}
    {unresolved.length > 0 && <details><summary>Unresolved transactions ({unresolved.length})</summary>
      <ul>{unresolved.map(row => <li key={row.tx}>
        <a className="text-link" title={row.tx} href={`https://basescan.org/tx/${row.tx}`}>
          {row.tx.slice(0, 10)}… · Block {number.format(row.block)}</a>
        {" · "}{row.canonical_receipt ? "Receipt matched · trade classification unresolved" : "Canonical evidence unavailable"}
      </li>)}</ul>
    </details>}
  </section>;
}
