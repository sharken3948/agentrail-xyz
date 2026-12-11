import Link from "next/link";
import { copyableTrader, notCopyableNotice } from "@/lib/copy-trading/copyable";
import { ArrowLeft, ArrowRight, ArrowUpRight, BadgeCheck, Clock3, ShieldCheck } from "lucide-react";
import { notFound } from "next/navigation";
import { formatUnits } from "viem";
import { shortWallet, usdc } from "@/components/trader-cards";
import { getMonitor } from "@/lib/copy-trading/runtime";
import { walletSnapshot } from "@/lib/performance/local-snapshot";
import { parseBaseAddress } from "@/lib/wallets/model";
import { capacityFullNotice, copyScopeNotice, demoAgent, demoAgentLabel, demoAgentNotice, exactUsdc, isDemoAgent, provenCopyReceipts } from "@/lib/copy-trading/copy-guide";
import { monitorFacts, snapshotFacts } from "@/lib/copy-trading/trader-facts";
import { BetaNotice } from "@/components/beta-notice";
import { copySlotsFull } from "@/lib/copy-trading/capacity";
import { TraderFactList } from "@/components/trader-facts";

export const metadata = { title: "Trader Profile" };

export default async function TraderPage({ params }: { params: Promise<{ wallet: string }> }) {
  const wallet = parseBaseAddress((await params).wallet);
  if (!wallet) notFound();
  const past = walletSnapshot.lookup(wallet)?.performance;
  const monitor = await getMonitor(wallet);
  const checkedRange = monitor && monitor.from <= monitor.through;
  const agentIds = past?.trades.length ? past.agents.map(agent => agent.id) :
    monitor?.trades.length && ["checked", "catching-up"].includes(monitor.status) ? [monitor.agentId] : [];
  // The same rule as the server's eligibleTrader: snapshot trades, or a checked monitor with trades.
  const eligible = agentIds.length > 0;
  // Copying is offered only with at least one NVDAc trade on record; the page itself stays reachable.
  const copyable = eligible && copyableTrader(wallet, monitor);
  const demo = isDemoAgent(wallet);
  const slotsFull = copyable && await copySlotsFull();
  const facts = past?.trades.length ? snapshotFacts(past) : monitor?.trades.length ? monitorFacts(monitor) : null;
  return <div className="product copy-page">
    <Link className="text-link copy-back" href="/traders"><ArrowLeft size={16} /> Explore traders</Link>
    <header className="product-heading profile-heading">
      <div><span className="copy-kicker">{demo ? <><BadgeCheck size={16} /> {demoAgentLabel} · ERC-8004 #{demoAgent.agentId}</> : eligible ? <><BadgeCheck size={16} /> Verified B20 activity</> : "Historical lookup"}</span>
        <h1>{shortWallet(wallet)}</h1><p className="full-wallet">{wallet}</p></div>
      {copyable && <Link className="primary" href={"/copy?trader=" + wallet}>Set up copy strategy <ArrowRight size={17} /></Link>}
    </header>
    {demo && <p className="copy-footnote" role="note">{demoAgentNotice}</p>}
    {slotsFull && <p className="capacity-notice" role="alert">{capacityFullNotice}</p>}
    {eligible && <section className="copy-card copy-section" aria-labelledby="copy-facts-title">
      <h2 id="copy-facts-title">Copy facts</h2>
      {facts && <TraderFactList facts={facts} />}
      {copyable ? <><p>{copyScopeNotice}</p><BetaNotice /></> : <p className="copy-error" role="note">{notCopyableNotice}</p>}
    </section>}
    {demo && <section className="copy-card copy-section" aria-labelledby="proven-title">
      <h2 id="proven-title"><BadgeCheck size={19} /> Proven on Base Mainnet</h2>
      <p>In a controlled pilot, the Agentrail worker copied this agent&apos;s trades automatically from a follower Smart Wallet. These are the follower&apos;s copy receipts.</p>
      <ul className="copy-trades">{provenCopyReceipts.map(receipt => <li key={receipt.hash}>
        <strong>Copy {receipt.side} · NVDAc</strong><span>{receipt.detail} · {receipt.date}</span>
        <a className="text-link" href={"https://basescan.org/tx/" + receipt.hash}>Receipt <ArrowUpRight size={14} /></a></li>)}</ul>
    </section>}
    {!eligible && <section className="copy-card"><h2>No verified trades for this wallet</h2>
      <p>Provide its ERC-8004 agent ID to check for a registered wallet match and supported B20 settlement in a bounded finalized Base interval.</p></section>}
    {past && <section className="copy-section">
      <div className="copy-section-head"><div><h2>Historical performance</h2><p>Verified subset through Base block {walletSnapshot.range.to.toLocaleString("en-US")}</p></div></div>
      <div className="profile-metrics">
        <div className="copy-card"><span>Verified trades</span><strong>{(past.buys + past.sells).toLocaleString("en-US")}</strong><small>{past.buys} buys · {past.sells} sells</small></div>
        <div className="copy-card"><span>Settled volume</span><strong>{usdc(String(past.volume))} USDC</strong><small>Gross activity</small></div>
        <div className="copy-card"><span>Realized PnL</span><strong>{past.realized === null ? "Unavailable" : usdc(String(past.realized)) + " USDC"}</strong>
          <small>{past.pricedSales ? "Proven basis for " + past.pricedSales + " of " + past.sells + " sales, before network fees" : "No verified cost basis"}</small></div>
      </div>
    </section>}
    <section className="copy-section copy-card">
      <div className="copy-section-head"><div><h2>Monitored Base activity</h2><p>{checkedRange
        ? "Finalized blocks " + monitor.from.toLocaleString("en-US") + "–" + monitor.through.toLocaleString("en-US")
        : monitor ? "Registration checkpoint at Base block " + monitor.through.toLocaleString("en-US") + "."
          : "A new monitoring window has yet to be checked."}</p></div><Clock3 size={20} /></div>
      {monitor && <p className="copy-footnote">{monitor.status === "checked" ? "Checked" : monitor.status.replace("-", " ")} · {new Date(monitor.checkedAt).toISOString().slice(0, 16).replace("T", " ")} UTC · Single-pool settlements</p>}
      {monitor?.trades.length ? <TradeRows trades={monitor.trades} /> : <p>No verified trades are available in the monitored window.</p>}
      {monitor?.positions && monitor.positions.length > 0 && <details className="copy-details"><summary>Source holdings at the monitored block</summary>
        {monitor.positions.map(position => <div key={position.token}>{position.symbol} · {formatUnits(BigInt(position.balanceRaw), position.decimals)}</div>)}</details>}
    </section>
    {past && <section className="copy-section copy-card">
      <h2>Recent historical trades</h2>
      <TradeRows trades={past.trades.slice().sort((a, b) => b.block - a.block).slice(0, 8).map(trade => ({
        ...trade, usdcRaw: String(trade.usdc),
      }))} />
    </section>}
    <section className="copy-card copy-section"><h2><ShieldCheck size={19} /> Risk and verification</h2>
      <p>Copy results can differ because of liquidity, delays and price movement. Issuer restrictions can block a B20 token transfer or sale. ERC-8004 identifies the registered wallet.</p>
      <details className="copy-details"><summary>ERC-8004 and receipt evidence</summary>
        {agentIds.map(id => <div key={id}><Link className="text-link" href={"/agents/identity?id=" + id}>ERC-8004 #{id} <ArrowUpRight size={15} /></Link></div>)}
        {past && <Link className="text-link" href={"/wallets?evidence=1&wallet=" + wallet}>Historical evidence and coverage <ArrowUpRight size={15} /></Link>}
      </details>
    </section>
  </div>;
}

function TradeRows({ trades }: { trades: { hash: string; block: number; side: string; symbol: string; usdcRaw: string; logIndex?: number }[] }) {
  return <ul className="copy-trades">{trades.map(trade => <li key={trade.hash + ":" + (trade.logIndex ?? trade.symbol)}>
    <div><span className={"trade-side " + trade.side.toLowerCase()}>{trade.side}</span><strong>{trade.symbol}</strong></div>
    <div><span>{exactUsdc(trade.usdcRaw)} USDC</span><a className="text-link" href={"https://basescan.org/tx/" + trade.hash} aria-label={"Receipt for " + trade.symbol + " at block " + trade.block}>{trade.block.toLocaleString("en-US")} <ArrowUpRight size={13} /></a></div>
  </li>)}</ul>;
}
