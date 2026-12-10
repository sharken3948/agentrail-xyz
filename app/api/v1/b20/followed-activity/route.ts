import { marketQuery } from "@/lib/performance/public-query";
import { catalogSymbol } from "@/lib/b20/catalog";
import { walletPerformanceView } from "@/lib/performance/wallet-view";
import { parseBaseAddress } from "@/lib/wallets/model";

const headers = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  const query = marketQuery(request, ["wallet"]);
  if (!query) return Response.json({ error: "invalid-query" }, { status: 400, headers });
  const wallet = parseBaseAddress(query.get("wallet"));
  const view = wallet && await walletPerformanceView(wallet);
  if (!view || !view.record.performance) {
    return Response.json({ error: "Choose a verified agent wallet." }, { status: 404, headers });
  }
  if (view.refresh && view.forward === undefined) {
    return Response.json({ error: "The verified activity feed is temporarily unavailable." }, { status: 503, headers });
  }

  return Response.json({ chainId: 8453, wallet: view.record.wallet, coverage: {
    fullChainCompleteness: false, forward: view.forwardCoverage,
  }, trades: view.observedTrades.map(trade => ({
    ...trade, symbol: catalogSymbol(trade.token) ?? trade.token,
  })) }, { headers });
}
