import "server-only";

import { walletSnapshot } from "@/lib/performance/local-snapshot";
import type { RankedWallet } from "@/lib/performance/snapshot";
import type { Monitor } from "./monitor";

function summarize({ wallet, performance }: RankedWallet) {
  return {
    wallet, agentIds: performance.agents.map(agent => agent.id),
    trades: performance.buys + performance.sells,
    volumeRaw: String(performance.volume),
    realizedRaw: performance.realized === null ? null : String(performance.realized),
    pricedSales: performance.pricedSales,
    sells: performance.sells,
    asOf: performance.time,
    assets: [...new Set(performance.trades.map(trade => trade.symbol))].slice(0, 5),
  };
}

export const traderDirectory = {
  from: walletSnapshot.range.from, through: walletSnapshot.range.to,
  traders: walletSnapshot.leaderboard("trades").map(summarize),
};

export function historicalTrader(wallet: string) {
  const record = walletSnapshot.lookup(wallet);
  return record?.performance?.trades.length ? summarize({ wallet: record.wallet, performance: record.performance }) : null;
}

// Live ERC-8004 agents verified by the finalized-block monitor rather than the historical snapshot.
// Explore Traders lists them first, labeled as verified agents.
export const verifiedAgents = [{ wallet: "0x76c845aa82a99ec2d7799645b13963ddfcd43940", agentId: "1233431" }] as const;

export function monitoredTrader(wallet: string, agentId: string, monitor: Monitor | null) {
  if (!monitor || monitor.agentId !== agentId || !monitor.trades.length || !["checked", "catching-up"].includes(monitor.status)) return null;
  return {
    wallet: wallet.toLowerCase(), agentIds: [agentId], label: "Verified ERC-8004 agent #" + agentId,
    trades: monitor.trades.length,
    volumeRaw: String(monitor.trades.reduce((sum, trade) => sum + BigInt(trade.usdcRaw), BigInt(0))),
    realizedRaw: null, pricedSales: 0,
    sells: monitor.trades.filter(trade => trade.side === "SELL").length,
    assets: [...new Set(monitor.trades.map(trade => trade.symbol))].slice(0, 5),
  };
}
