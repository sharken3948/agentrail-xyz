import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { TradeEvidenceInspector } from "./trade-evidence-inspector";
import { maxRange, type scanB20 } from "@/lib/b20/evidence";

const explorer = "https://basescan.org";

function timestampLabel(value: bigint | null) {
  if (value === null || value < 0 || value > 8640000000000) return "Unavailable";
  return new Date(Number(value) * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC");
}

export function B20Evidence({ evidence, pathname, subject, registered = false }: {
  evidence: Awaited<ReturnType<typeof scanB20>>;
  pathname: string;
  subject: Record<string, string>;
  registered?: boolean;
}) {
  return <>
    {evidence.status === "invalid" && <p role="alert">Enter both block bounds within a {maxRange.toLocaleString("en-US")}-block range, ending at or before finalized Base block {String(evidence.head)}. Submit a fresh search to reset pagination.</p>}
    {evidence.status === "window-changed" && <p role="alert">The provider changed this window. Submit a fresh search before continuing.</p>}
    {evidence.status === "too-dense" && <p role="alert">Too many logs were returned. Narrow the block range.</p>}
    {evidence.status === "limited" && <p role="alert">The Base RPC limited this query. Coverage is unknown. Try again later, narrow the block range, or use a dedicated provider.</p>}
    {evidence.status === "unavailable" && <p role="alert">The Base RPC did not complete this scan. Coverage is unknown. Try again shortly.</p>}
    {evidence.status === "ok" && <>
      <p>Scanned blocks {String(evidence.window.start)}–{String(evidence.window.end)} of {String(evidence.window.from)}–{String(evidence.window.to)}. {evidence.count} matching transfer logs in this window.</p>
      {evidence.rows.length === 0 && <p role="status">No matching B20 transfers were returned for this window. Coverage is limited to the returned evidence.</p>}
      <ul className="b20-observations">
        {evidence.rows.map(row => <li className="panel standalone" key={`${row.blockHash}:${row.logIndex}`}>
          <div className="flex flex-wrap items-center gap-2">
            <h3><a className="identity-link" href={`${explorer}/token/${row.asset.address}`}>{row.asset.symbol}</a> transfer</h3>
            <span className={row.confirmed ? "status status-wallet-verified" : "status status-pending"}>
              {row.confirmed ? "Receipt-confirmed log" : "Receipt match unavailable"}
            </span>
          </div>
          <dl>
            <dt>Transaction hash</dt><dd><a className="identity-link" href={`${explorer}/tx/${row.hash}#eventlog`}>{row.hash}</a> · Log {row.logIndex}</dd>
            <dt>Block and timestamp</dt><dd><a className="identity-link" href={`${explorer}/block/${row.block}`}>{String(row.block)}</a> · {timestampLabel(row.timestamp)}</dd>
            <dt>Token sender</dt><dd><a className="identity-link" href={`${explorer}/address/${row.from}`}>{row.from}</a></dd>
            <dt>Token recipient</dt><dd><a className="identity-link" href={`${explorer}/address/${row.to}`}>{row.to}</a></dd>
            <dt>Raw token amount</dt><dd>{String(row.raw)} base units</dd>
            <dt>Transaction status</dt><dd>{row.receiptStatus === "success" ? "Succeeded" : row.receiptStatus === "reverted" ? "Reverted · inconsistent with a surviving transfer log" : "Receipt unavailable or inconsistent"}</dd>
            <dt>Block-end multiplier</dt><dd>{row.scaled?.multiplier ?? "Unavailable"}</dd>
            <dt>Share equivalent</dt><dd>{row.scaled ? `${row.scaled.shares} (derived at block end)` : "Unavailable"}</dd>
          </dl>
          <TradeEvidenceInspector registered={registered} result={row.classification} hash={row.hash} transferIndex={row.logIndex} executionFee={row.executionFee} l1Fee={row.l1Fee} />
        </li>)}
      </ul>
      {evidence.next && <Link prefetch={false} className="primary" href={{ pathname, query: {
        ...subject, from: String(evidence.window.from), to: String(evidence.window.to),
        end: String(evidence.next.end), offset: String(evidence.next.offset),
        ...(evidence.next.offset > 0 ? { windowFingerprint: evidence.windowFingerprint } : {}),
      } }}>{evidence.next.offset ? "Next transfers" : "Scan older blocks"} <ArrowRight size={17} /></Link>}
    </>}
  </>;
}
