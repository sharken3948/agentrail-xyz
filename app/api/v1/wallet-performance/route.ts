import { marketQuery } from "@/lib/performance/public-query";
import { identityRegistry } from "@/lib/identity/registry";
import { walletSnapshot } from "@/lib/performance/local-snapshot";
import { walletPerformanceView } from "@/lib/performance/wallet-view";
import { parseBaseAddress } from "@/lib/wallets/model";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const query = marketQuery(request, ["wallet", "sort", "view"]);
  const headers = { "Cache-Control": "no-store" };
  if (!query || (query.has("sort") && !["volume", "trades"].includes(query.get("sort")!)) ||
      (query.has("view") && query.get("view") !== "verified") ||
      (query.has("wallet") && (query.has("view") || query.has("sort")))) {
    return Response.json({ error: "invalid-query" }, { status: 400, headers });
  }
  if (!query.has("wallet")) {
    const cache = { headers: { "Cache-Control": "public, max-age=60, s-maxage=300" } };
    const sort = query.get("sort") === "trades" ? "trades" : "volume";
    if (query.get("view") === "verified") {
      const wallets = walletSnapshot.verifiedProfiles(sort).map(({ wallet, performance }) => ({
        wallet, status: "VERIFIED", agentIds: performance.agents.map(agent => agent.id),
        verifiedBuys: performance.buys, verifiedSells: performance.sells, settledUsdcRaw: String(performance.volume),
        pnlStatus: performance.pnlStatus, observedThrough: performance.block,
      }));
      return Response.json({ chainId: 8453, source: "historical-snapshot", range: walletSnapshot.range, sort, wallets }, cache);
    }
    return Response.json({ source: "historical-snapshot", range: walletSnapshot.range, sort,
      wallets: walletSnapshot.leaderboard(sort) }, cache);
  }
  const wallet = parseBaseAddress(query.get("wallet"));
  if (!wallet) return Response.json({ error: "invalid-wallet" }, { status: 400, headers });
  const view = await walletPerformanceView(wallet);
  if (!view) return Response.json({ error: "wallet-unavailable" }, { status: 404, headers });
  return Response.json({ chainId: 8453, source: "historical-snapshot", range: walletSnapshot.range, record: view.record,
    identityEvidence: { status: view.record.performance ? "historically-verified" : "incomplete", registry: identityRegistry,
      bindings: view.record.performance?.agents ?? [] },
    coverage: { fullChainCompleteness: false, forward: view.forwardCoverage },
    forward: view.forward ?? null, importedCheckpoint: view.imported, report: view.published?.report ?? null,
    analysis: view.published?.report ? null : view.localAnalysis,
    assets: view.assets, observedTrades: view.observedTrades, unrealizedPnl: "trusted-prices-unavailable" }, { headers });
}
