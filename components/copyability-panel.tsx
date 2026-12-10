"use client";

import { useEffect, useState, type FormEvent } from "react";
import { formatUnits } from "viem";
import type { CopyabilityAssessment, CopyPositionEvidence } from "@/lib/performance/copyability";

type Asset = { token: string; symbol: string; position: CopyPositionEvidence | null };
const labels: Record<CopyabilityAssessment["status"], string> = {
  unavailable: "Live market evidence unavailable",
  stale: "Market evidence expired or changed",
  "no-supported-route": "No direct USDC pool on the checked factories",
  "quote-unavailable": "No verified two-way quote on the checked pools",
  "impact-too-high": "Quote exceeds the 5% pool price movement limit",
  quoted: "Two-way market quote available",
};
const percent = (bps: number) => (bps / 100).toLocaleString("en-US", { maximumFractionDigits: 2 }) + "%";
const usdc = (raw: string) => formatUnits(BigInt(raw), 6) + " USDC";

function Quote({ data }: { data: CopyabilityAssessment }) {
  const route = data.route;
  const [expired, setExpired] = useState(() => Boolean(data.expiresAt && data.expiresAt * 1000 <= Date.now()));
  useEffect(() => {
    if (!data.expiresAt) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, data.expiresAt * 1000 - Date.now()));
    return () => clearTimeout(timer);
  }, [data.expiresAt]);
  return <>
    <p role="status">{expired ? labels.stale : labels[data.status]}. Follower execution requires its own simulation.</p>
    <dl>
      {data.block && <>
        <dt>Checked Base block</dt><dd><a className="text-link" href={`https://basescan.org/block/${data.block.number}`}>{data.block.number.toLocaleString("en-US")}</a></dd>
        <dt>Quote expires (UTC)</dt><dd><time dateTime={new Date((data.expiresAt ?? 0) * 1000).toISOString()}>
          {new Date((data.expiresAt ?? 0) * 1000).toISOString().slice(11, 19)} UTC</time></dd>
      </>}
      <dt>Source wallet balance</dt><dd>{data.currentBalanceRaw === null ? "Unverified" : `${data.currentBalanceRaw} raw units at the checked block`}</dd>
      <dt>Transfer evidence</dt><dd>{data.transfer === "source-to-pool-simulated" ? `Source-to-pool transfer simulated for ${data.transferAmountRaw} raw units` :
        data.transfer === "no-balance" ? "No source balance to simulate" : "Unverified"}</dd>
      {route && !expired && <>
        <dt>Buy quote</dt><dd>{usdc(data.buyUsdcInRaw)} → {route.buyTokenOutRaw} raw token units</dd>
        <dt>Sell quote at the same block</dt><dd>{route.sellTokenInRaw} raw token units → {usdc(route.sellUsdcOutRaw)}</dd>
        <dt>Pool price movement</dt><dd>{percent(route.buyPriceMoveBps)} buy · {percent(route.sellPriceMoveBps)} sell</dd>
        <dt>Active pool liquidity</dt><dd>{route.inRangeLiquidityRaw} raw liquidity units</dd>
        <dt>Evidence</dt><dd><a className="text-link" href={`https://basescan.org/address/${route.pool}`}>Pool</a>{" · "}
          <a className="text-link" href={`https://basescan.org/address/${route.quoter}`}>Quoter</a>{" · "}
          <a className="text-link" href={`https://basescan.org/address/${route.router}`}>Router</a></dd>
      </>}
      <dt>Execution slippage</dt><dd>Unavailable until follower execution is simulated</dd>
    </dl>
  </>;
}

export function CopyabilityPanel({ wallet, assets }: { wallet: string; assets: Asset[] }) {
  const [selected, setSelected] = useState(assets[0]?.token ?? "");
  const [result, setResult] = useState<{ assessment: CopyabilityAssessment | null; status: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  if (assets.length === 0) return null;
  const asset = assets.find(row => row.token === selected);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setResult(null);
    setLoading(true);
    try {
      const response = await fetch("/api/v1/b20/copyability?" + new URLSearchParams({ wallet, token: selected }),
        { cache: "no-store", signal: AbortSignal.timeout(15_000) });
      const body = await response.json();
      setResult(response.ok ? body : { assessment: null,
        status: response.status === 429 ? "rate-limited" : response.status === 404 ? "unsupported" : "unavailable" });
      setRevision(value => value + 1);
    } catch {
      setResult({ assessment: null, status: "unavailable" });
    } finally { setLoading(false); }
  }

  return <section className="panel standalone identity-panel" aria-labelledby="copyability-title">
    <h2 id="copyability-title">Position and trade copyability</h2>
    <p>Check a 10 USDC market quote for a token in this wallet’s verified holdings or trading history. Quotes use direct Base USDC pools on supported Slipstream factories.</p>
    <form className="filters" onSubmit={submit}>
      <label className="flex flex-wrap items-center gap-3" htmlFor="copyability-token">Token
        <select id="copyability-token" value={selected} disabled={loading} onChange={event => {
          setSelected(event.target.value);
          setResult(null);
        }}>
          {assets.map(({ token, symbol, position }) => <option key={token} value={token}>
            {symbol || `…${token.slice(-8)}`}{position ? " · observed holding" : " · trade history"}
          </option>)}
        </select>
      </label>
      <button type="submit" className="primary" disabled={loading}>{loading ? "Checking…" : "Check market"}</button>
    </form>
    {asset?.position ? <p>Balance observed at block {asset.position.observedThrough.toLocaleString("en-US")}. Copy Position requires a fresh positive balance and follower execution evidence.</p> :
      <p>Copy Position is unavailable for this asset without a verified holding.</p>}
    <p>Follow &amp; Copy will require a newly verified trade and a fresh quote for the follower’s size.</p>
    {result?.assessment ? <Quote key={revision} data={result.assessment} /> : result && <p role="status">
      {result.status === "market-check-disabled" ? "Live market checks are unavailable in this environment." :
        result.status === "rate-limited" ? "Market request limit reached. Try again shortly." :
        result.status === "unsupported" ? "This asset or wallet is unsupported." : "Live market evidence unavailable."}
    </p>}
  </section>;
}
