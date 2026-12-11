import Link from "next/link";
import { ArrowUpRight, BadgeCheck } from "lucide-react";
import { formatUnits } from "viem";
import type { TraderFacts } from "@/lib/copy-trading/trader-facts";
import { TraderFactList } from "./trader-facts";

type TraderCard = { wallet: string; agentIds: string[]; trades: number; realizedRaw: string | null; pricedSales: number; sells: number; volumeRaw: string; assets: string[]; label?: string; facts?: TraderFacts };
export const shortWallet = (wallet: string) => wallet.slice(0, 8) + "…" + wallet.slice(-4);
export function usdc(raw: string) {
  const amount = Number(formatUnits(BigInt(raw), 6));
  if (amount > 0 && amount < 0.01) return "<0.01";
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(amount);
}

export function TraderCards({ traders }: { traders: TraderCard[] }) {
  return <div className="trader-grid">{traders.map(trader =>
    <Link className={trader.label ? "trader-card trader-card-verified" : "trader-card"} key={trader.wallet} href={"/traders/" + trader.wallet}>
      <div className="trader-card-top">
        <span className="trader-icon" aria-hidden>{trader.wallet.slice(2, 4).toUpperCase()}</span>
        <div><strong>{shortWallet(trader.wallet)}</strong><span><BadgeCheck size={13} /> {trader.label ?? "ERC-8004 #" + trader.agentIds[0]}</span></div>
        <ArrowUpRight size={18} className="card-arrow" aria-hidden />
      </div>
      {trader.facts ? <TraderFactList facts={trader.facts} compact /> : <dl className="copy-metrics">
        <div><dt>Verified trades</dt><dd>{trader.trades.toLocaleString("en-US")}</dd></div>
        <div><dt>Settled volume</dt><dd>{usdc(trader.volumeRaw)} <small>USDC</small></dd></div>
      </dl>}
      <div className="trader-assets">{trader.assets.slice(0, 4).map(asset => <span key={asset}>{asset}</span>)}</div>
    </Link>
  )}</div>;
}
