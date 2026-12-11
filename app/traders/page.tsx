import Link from "next/link";
import { ArrowRight, Search } from "lucide-react";
import { TraderCards } from "@/components/trader-cards";
import { getMonitor } from "@/lib/copy-trading/runtime";
import { monitoredTrader, traderDirectory, verifiedAgents } from "@/lib/copy-trading/traders";
import { parseBaseAddress } from "@/lib/wallets/model";
import { capacityFullNotice, copyScopeNotice, demoAgentLabel, demoAgentNotice, isDemoAgent } from "@/lib/copy-trading/copy-guide";
import { monitorFacts, snapshotFacts } from "@/lib/copy-trading/trader-facts";
import { walletSnapshot } from "@/lib/performance/local-snapshot";
import { BetaNotice } from "@/components/beta-notice";
import { copySlotsFull } from "@/lib/copy-trading/capacity";
import { copyableTrader, hiddenTradersLine } from "@/lib/copy-trading/copyable";

export const metadata = { title: "Explore Traders" };
const pageSize = 12;

export default async function TradersPage({ searchParams }: { searchParams: Promise<{ q?: string; page?: string }> }) {
  const params = await searchParams;
  const search = typeof params.q === "string" ? params.q.trim().slice(0, 80) : "";
  const match = search.toLowerCase();
  const matches = (trader: { wallet: string; agentIds: string[]; assets: string[] }) => !match || trader.wallet.includes(match) ||
    trader.agentIds.includes(match.replace(/^#/, "")) || trader.assets.some(asset => asset.toLowerCase() === match);
  // Verified live agents appear only once their finalized monitor shows copyable trades.
  const verified = (await Promise.all(verifiedAgents.map(async agent => {
    const monitor = await getMonitor(agent.wallet);
    const trader = monitoredTrader(agent.wallet, agent.agentId, monitor);
    return trader && monitor ? { ...trader, facts: monitorFacts(monitor) } : null;
  }))).filter(trader => trader !== null).filter(matches)
    .map(trader => isDemoAgent(trader.wallet) ? { ...trader, label: demoAgentLabel + " · #" + trader.agentIds[0] } : trader);
  // Only traders with at least one NVDAc trade on record are offered; their pages stay reachable by URL.
  const notShown = traderDirectory.traders.filter(trader => !copyableTrader(trader.wallet)).length;
  const rows = traderDirectory.traders.filter(trader => copyableTrader(trader.wallet) && matches(trader) && !verified.some(agent => agent.wallet === trader.wallet))
    .map(trader => {
      const performance = walletSnapshot.lookup(trader.wallet)?.performance;
      return performance ? { ...trader, facts: snapshotFacts(performance) } : trader;
    });
  const slotsFull = await copySlotsFull();
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(params.page) || 1)));
  const address = parseBaseAddress(search);
  const link = (value: number) => "/traders?" + new URLSearchParams({ ...(search && { q: search }), page: String(value) });

  return <div className="product copy-page">
    <header className="product-heading"><span className="copy-kicker">Base Mainnet</span><h1>Explore traders</h1>
      <p>Pick a verified ERC-8004 trader agent and copy its NVDAc trades from your own Smart Wallet. Facts below come from recorded Base trades only.</p>
      <p className="copy-footnote">{copyScopeNotice}</p></header>
    <BetaNotice />
    {slotsFull && <p className="capacity-notice" role="alert">{capacityFullNotice}</p>}
    <div className="trader-toolbar">
      <form action="/traders" className="trader-search"><label><Search size={18} /><input name="q" defaultValue={search} maxLength={80} placeholder="Search by wallet, agent ID or token" aria-label="Search by wallet, agent ID or token" /></label><button className="copy-secondary">Search</button></form>
      <span>{rows.length + verified.length} {rows.length + verified.length === 1 ? "trader" : "traders"} · NVDAc copying for every listed trader</span>
    </div>
    {page === 1 && verified.length > 0 && <section className="trader-verified" aria-label={demoAgentLabel}>
      <p className="copy-kicker">{demoAgentLabel} · verified ERC-8004</p>
      <p className="copy-footnote">{demoAgentNotice}</p>
      <TraderCards traders={verified} />
    </section>}
    {rows.length ? <TraderCards traders={rows.slice((page - 1) * pageSize, page * pageSize)} /> : verified.length ? null :
      <div className="copy-card"><h2>No historical match</h2><p>Try another wallet, ERC-8004 agent ID or B20 symbol.</p>
        {address && <Link className="text-link" href={"/traders/" + address}>Check this wallet <ArrowRight size={16} /></Link>}</div>}
    {notShown > 0 && <p className="copy-footnote">{hiddenTradersLine(notShown)}</p>}
    {pages > 1 && <nav className="copy-pagination" aria-label="Trader pages">
      {page > 1 && <Link className="copy-secondary" href={link(page - 1)}>Previous</Link>}
      <span>Page {page} of {pages}</span>
      {page < pages && <Link className="copy-secondary" href={link(page + 1)}>Next</Link>}
    </nav>}
    <p className="copy-footnote">Recorded trades come from a bounded Base snapshot (through block {walletSnapshot.range.to.toLocaleString("en-US")}) or the live monitor. Realized PnL shows only where a matched buy and sell is proven, otherwise n/a. Past trades do not predict future trades.</p>
  </div>;
}
