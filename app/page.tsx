import Link from "next/link";
import { ArrowRight, ChartNoAxesCombined, Radio, ShieldCheck, Wallet } from "lucide-react";
import { TraderCards } from "@/components/trader-cards";
import { traderDirectory } from "@/lib/copy-trading/traders";
import { copyableTrader } from "@/lib/copy-trading/copyable";

export default function OverviewPage() {
  return <div className="product">
    <section className="copy-hero">
      <div className="copy-hero-content">
        <span className="copy-kicker"><span className="base-indicator" /> Base Mainnet <span className="copy-divider" /> NVDAc copy trading · beta</span>
        <h1>Copy B20 traders<br /> <em>on Base.</em></h1>
        <p>Pick a verified trader, set a USDC budget and let Agentrail copy their NVDAc trades from your own Smart Wallet.</p>
        <div className="copy-actions">
          <Link className="primary" href="/traders">Explore traders <ArrowRight size={17} /></Link>
          <Link className="copy-secondary" href="/copy">My Copy Trading</Link>
        </div>
        <div className="copy-preview-note"><ShieldCheck size={15} /> Live on Base Mainnet. Your funds stay in your own Smart Wallet, and each grant is capped at 2 USDC.</div>
      </div>
      <aside className="copy-hero-aside" aria-label="How Agentrail works">
        <div className="copy-orbit" aria-hidden />
        <div className="copy-flow">
          <div><span><ChartNoAxesCombined size={20} /></span><div><strong>Choose a trader</strong><small>Verified B20 trades on Base</small></div></div>
          <div><span><Wallet size={20} /></span><div><strong>Set your limits</strong><small>USDC allocation and per-trade cap</small></div></div>
          <div><span><Radio size={20} /></span><div><strong>Copy automatically</strong><small>BUY and SELL copied within your limits</small></div></div>
        </div>
      </aside>
    </section>
    <section className="copy-section">
      <div className="copy-section-head"><div><h2>Explore verified traders</h2><p>Most verified trades in the historical dataset</p></div>
        <Link href="/traders" className="text-link">View all traders <ArrowRight size={16} /></Link></div>
      <TraderCards traders={traderDirectory.traders.filter(trader => copyableTrader(trader.wallet)).slice(0, 3)} />
    </section>
  </div>;
}
