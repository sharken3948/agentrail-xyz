import "server-only";

import { catalogSymbol } from "@/lib/b20/catalog";
import { readWalletAnalysis } from "@/lib/wallet-analysis/report";
import { readPublicWalletEvidence } from "@/lib/wallet-refresh/public-evidence";
import { refreshRuntime } from "@/lib/wallet-refresh/runtime";
import type { CopyPositionEvidence, FollowTradeEvidence } from "./copyability";
import holdings from "@/data/b20-wallet-holdings.json";
import { emptyTotals, type PublicRefresh } from "@/lib/wallet-refresh/model";
import { walletSnapshot } from "./local-snapshot";

export async function walletPerformanceView(wallet: string, fresh = false) {
  const record = walletSnapshot.lookup(wallet);
  if (!record) return null;
  const refresh = record.performance ? refreshRuntime() : null;
  const [evidence, localAnalysis] = await Promise.all([
    refresh ? readPublicWalletEvidence(refresh.jobs, record.wallet, fresh).catch(() => undefined) : null,
    record.performance ? readWalletAnalysis(record.wallet) : null,
  ]);
  const forward = evidence?.forward;
  const publication = evidence?.published;
  const published = publication?.report?.source === "historical-fixture" ? null : publication ?? null;
  const analysis = published?.report?.report ?? localAnalysis;
  const forwardCoverage = !refresh ? "disabled" : forward === undefined ? "unavailable" : forward?.quarantined ? "quarantined"
    : forward?.result ? "verified" : "no-checkpoint";
  const history = new Map<string, FollowTradeEvidence>();
  const assets = new Map<string, string>();
  const positions = new Map<string, CopyPositionEvidence>();

  for (const trade of record.performance?.trades ?? []) {
    assets.set(trade.asset, trade.symbol);
    history.set(trade.hash, { chainId: 8453, mode: "follow-trade", source: "historical-snapshot", wallet: record.wallet,
      token: trade.asset, side: trade.side, hash: trade.hash, block: trade.block, settledUsdcRaw: String(trade.usdc) });
  }
  for (const trade of analysis?.trades ?? []) {
    const token = trade.token.toLowerCase();
    assets.set(token, trade.symbol);
    if (!history.has(trade.tx)) history.set(trade.tx, { chainId: 8453, mode: "follow-trade", source: "seven-day-analysis",
      wallet: record.wallet, token, side: trade.status, hash: trade.tx, block: trade.block, settledUsdcRaw: trade.usdc_raw });
  }
  const archived = (holdings as Record<string, Pick<PublicRefresh, "through" | "positions">>)[record.wallet];
  const imported: PublicRefresh | null = archived && !forward?.quarantined ?
    { ...archived, from: null, refreshedAt: null, totals: emptyTotals } : null;
  const checkpoint = forward?.result ?? imported;
  for (const trade of checkpoint?.recentTrades ?? []) {
    const token = trade.token.toLowerCase();
    if (!assets.has(token)) assets.set(token, catalogSymbol(token) ?? "");
    if (!history.has(trade.hash)) history.set(trade.hash, { chainId: 8453, mode: "follow-trade", source: "verified-forward-refresh",
      wallet: record.wallet, token, side: trade.side, hash: trade.hash, block: trade.block, settledUsdcRaw: trade.settledUsdcRaw });
  }
  const useReport = Boolean(!forward?.quarantined && analysis && analysis.stage_status === "finished" &&
    (!checkpoint || analysis.through_block > checkpoint.through));
  if (useReport && analysis) {
    for (const row of analysis.positions) {
      const token = row.token.toLowerCase();
      if (row.current_raw === null || BigInt(row.current_raw) === BigInt(0)) continue;
      assets.set(token, row.symbol);
      positions.set(token, { mode: "copy-position", wallet: record.wallet, token, observedThrough: analysis.through_block,
        balanceRaw: row.current_raw, unknownBasisRaw: row.unknown_basis_raw, source: "seven-day-analysis" });
    }
  } else if (checkpoint && !forward?.quarantined) {
    for (const row of checkpoint.positions) {
      if (BigInt(row.balanceRaw) === BigInt(0)) continue;
      const token = row.token.toLowerCase();
      assets.set(token, assets.get(token) ?? catalogSymbol(token) ?? "");
      positions.set(token, { mode: "copy-position", wallet: record.wallet, token, observedThrough: checkpoint.through,
        balanceRaw: row.balanceRaw, unknownBasisRaw: row.unknownBasisQuantityRaw, source: "verified-checkpoint" });
    }
  }
  return { record, refresh, forward, forwardCoverage, imported: forward?.result ? null : imported, localAnalysis, published, assets: [...assets].filter(([token]) => catalogSymbol(token) !== undefined).map(([token, symbol]) => ({ token, symbol,
    position: positions.get(token) ?? null })), observedTrades: [...history.values()].sort((a, b) => b.block - a.block ||
      a.hash.localeCompare(b.hash)) };
}
