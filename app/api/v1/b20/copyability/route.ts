import { marketQuery } from "@/lib/performance/public-query";
import { rejectMarketHead, withMarketAdmission } from "@/lib/performance/market-admission";
import { catalogSha256, catalogSymbol } from "@/lib/b20/catalog";
import { walletSnapshot } from "@/lib/performance/local-snapshot";
import { checkMarket } from "@/lib/performance/market";
import { walletPerformanceView } from "@/lib/performance/wallet-view";
import { parseBaseAddress } from "@/lib/wallets/model";

export const runtime = "nodejs";
export const maxDuration = 15;

export async function GET(request: Request) {
  const query = marketQuery(request, ["wallet", "token"]);
  if (!query) return Response.json({ code: "invalid-query", error: "Unexpected, duplicate or oversized query parameters." },
    { status: 400, headers: { "Cache-Control": "no-store" } });
  const token = parseBaseAddress(query.get("token"));
  const wallet = parseBaseAddress(query.get("wallet"));
  const headers = { "Cache-Control": "no-store" };
  if (!token || query.has("wallet") && !wallet) return Response.json({ error: "invalid-address" }, { status: 400, headers });
  const symbol = catalogSymbol(token);
  if (!symbol || (wallet && !walletSnapshot.lookup(wallet)?.performance)) {
    return Response.json({ error: "unsupported-asset-or-wallet" }, { status: 404, headers });
  }
  return withMarketAdmission(async () => {
    const [assessment, view] = await Promise.all([
      checkMarket(token, wallet),
      wallet ? walletPerformanceView(wallet) : null,
    ]);
    const asset = view?.assets.find(row => row.token === token.toLowerCase());
    return Response.json({ catalogSha256, symbol, assessment, position: asset?.position ?? null,
      status: assessment?.status ?? "market-check-disabled" }, { headers });
  });
}

export const HEAD = rejectMarketHead;
