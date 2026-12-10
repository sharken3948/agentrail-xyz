import Link from "next/link";
import { ArrowRight, Search } from "lucide-react";
import { TraderCards } from "@/components/trader-cards";
import { getMonitor } from "@/lib/copy-trading/runtime";
import { monitoredTrader, traderDirectory, verifiedAgents } from "@/lib/copy-trading/traders";
import { parseBaseAddress } from "@/lib/wallets/model";
import { demoAgentLabel, isDemoAgent } from "@/lib/copy-trading/copy-guide";

export const metadata = { title: "Explore Traders" };
const pageSize = 12;

export default async function TradersPage({ searchParams }: { searchParams: Promise<{ q?: string; page?: string }> }) {
  const params = await searchParams;
  const search = typeof params.q === "string" ? params.q.trim().slice(0, 80) : "";
  const match = search.toLowerCase();
  const matches = (trader: { wallet: string; agentIds: string[]; assets: string[] }) => !match || trader.wallet.includes(match) ||
    trader.agentIds.includes(match.replace(/^#/, "")) || trader.assets.some(asset => asset.toLowerCase() === match);
  // Verified live agents appear only once their finalized monitor shows copyable trades.
  const verified = (await Promise.all(verifiedAgents.map(async agent =>
    monitoredTrader(agent.wallet, agent.agentId, await getMonitor(agent.wallet))))).filter(trader => trader !== null).filter(matches)
    .map(trader => isDemoAgent(trader.wallet) ? { ...trader, label: demoAgentLabel + " · #" + trader.agentIds[0] } : trader);
  const rows = traderDirectory.traders.filter(trader => matches(trader) && !verified.some(agent => agent.wallet === trader.wallet));
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(params.page) || 1)));
  const address = parseBaseAddress(search);
  const link = (value: number) => "/traders?" + new URLSearchParams({ ...(search && { q: search }), page: String(value) });

  return <div className="product copy-page">
    <header className="product-heading"><span className="copy-kicker">Base Mainnet</span><h1>Explore traders</h1>
      <p>Find ERC-8004 wallets with verified B20 trades. Copying is available for NVDAc agents; the other wallets show historical data only.</p></header>
    <div className="trader-toolbar">
      <form action="/traders" className="trader-search"><label><Search size={18} /><input name="q" defaultValue={search} maxLength={80} placeholder="Search by wallet, agent ID or token" aria-label="Search by wallet, agent ID or token" /></label><button className="copy-secondary">Search</button></form>
      <span>{rows.length + verified.length} {rows.length + verified.length === 1 ? "trader" : "traders"} · {verified.length ? "Copyable demo agent and historical coverage" : "Historical coverage"}</span>
    </div>
    {page === 1 && verified.length > 0 && <section className="trader-verified" aria-label={demoAgentLabel}>
      <p className="copy-kicker">{demoAgentLabel} · verified ERC-8004 · copyable now</p>
      <TraderCards traders={verified} />
    </section>}
    {rows.length ? <TraderCards traders={rows.slice((page - 1) * pageSize, page * pageSize)} /> : verified.length ? null :
      <div className="copy-card"><h2>No historical match</h2><p>Try another wallet, ERC-8004 agent ID or B20 symbol.</p>
        {address && <Link className="text-link" href={"/traders/" + address}>Check this wallet <ArrowRight size={16} /></Link>}</div>}
    {pages > 1 && <nav className="copy-pagination" aria-label="Trader pages">
      {page > 1 && <Link className="copy-secondary" href={link(page - 1)}>Previous</Link>}
      <span>Page {page} of {pages}</span>
      {page < pages && <Link className="copy-secondary" href={link(page + 1)}>Next</Link>}
    </nav>}
    <p className="copy-footnote">Coverage is bounded. Settled volume measures activity, and does not measure returns.</p>
  </div>;
}
