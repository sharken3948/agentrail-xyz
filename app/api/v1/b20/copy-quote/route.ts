import { maxUint256 } from "viem";
import { marketQuery } from "@/lib/performance/public-query";
import { rejectMarketHead, withMarketAdmission } from "@/lib/performance/market-admission";
import { catalogSymbol } from "@/lib/b20/catalog";
import { quoteCopyExecution } from "@/lib/performance/copy-execution";
import { parseUsdcBudget } from "@/lib/performance/copy-plan";
import { configuredMarketClient } from "@/lib/performance/market";
import { walletSnapshot } from "@/lib/performance/local-snapshot";
import { walletPerformanceView } from "@/lib/performance/wallet-view";
import { parseBaseAddress } from "@/lib/wallets/model";

export const maxDuration = 20;

export async function GET(request: Request) {
  const query = marketQuery(request, ["wallet", "token", "follower", "amountRaw", "budgetUsdc", "side", "tradeHash", "reviewOnly"]);
  if (!query) return Response.json({ code: "invalid-query", error: "Unexpected, duplicate or oversized query parameters." },
    { status: 400, headers: { "Cache-Control": "no-store" } });
  const wallet = parseBaseAddress(query.get("wallet"));
  const token = parseBaseAddress(query.get("token"));
  const follower = parseBaseAddress(query.get("follower"));
  const raw = query.get("amountRaw");
  const decimal = query.get("budgetUsdc");
  const side = query.get("side");
  const hash = query.get("tradeHash")?.toLowerCase();
  const review = query.get("reviewOnly");
  const headers = { "Cache-Control": "no-store" };
  const fail = (status: number, code: string, error: string) => Response.json({ code, error }, { status, headers });
  const amount = raw === null ? decimal !== null && parseUsdcBudget(decimal)
    : decimal === null && /^[1-9]\d{0,77}$/.test(raw) && BigInt(raw);
  if (!wallet || !token || (query.has("follower") && !follower) || !amount || amount > maxUint256 ||
      (hash !== undefined && !/^0x[0-9a-f]{64}$/.test(hash)) || (side !== null && side !== "BUY" && side !== "SELL") ||
      (review !== null && review !== "1")) {
    return fail(400, "invalid-request", "Invalid Base address, trade reference, direction or USDC amount.");
  }
  if (!catalogSymbol(token)) return fail(404, "unsupported-asset", "This asset is outside the verified B20 catalog.");

  if (!walletSnapshot.lookup(wallet)?.performance) return fail(404, "unverified-wallet", "Choose a verified agent wallet.");

  const asset = token.toLowerCase();
  const sourceEvidence = (view: Awaited<ReturnType<typeof walletPerformanceView>>) => {
    if (!view?.record.performance) return null;
    const position = !hash && side !== "SELL" ? view.assets.find(row => row.token === asset)?.position : null;
    return position ?? ((hash || side) ? view.observedTrades.find(row => row.token === asset &&
      (!hash || row.hash === hash) && (!side || row.side === side)) : null);
  };
  const unusable = (view: Awaited<ReturnType<typeof walletPerformanceView>>) => view?.forwardCoverage === "quarantined" ||
    view?.forwardCoverage === "unavailable";
  const checkpointUnavailable = () => fail(409, "checkpoint-unavailable", "The agent’s verified checkpoint cannot be used for execution right now.");
  const sourceUnavailable = () => fail(404, "source-evidence-unavailable", "No verified source evidence for this direction and asset.");
  const initial = await walletPerformanceView(wallet);
  if (unusable(initial)) return checkpointUnavailable();
  const source = sourceEvidence(initial);
  if (!source) return sourceUnavailable();

  return withMarketAdmission(async () => {
    const live = initial?.refresh ? await walletPerformanceView(wallet, true) : initial;
    if (unusable(live)) return checkpointUnavailable();
    const evidence = live === initial ? source : sourceEvidence(live);
    if (!evidence) return sourceUnavailable();
    const client = configuredMarketClient();
    if (!client) return fail(503, "market-check-disabled", "Live execution quotes are unavailable in this deployment.");
    const result = await quoteCopyExecution(client, token, amount, evidence.mode === "follow-trade" && evidence.side === "SELL",
      follower, evidence.mode === "copy-position" ? wallet : null);
    if ("error" in result) {
      const status = result.code === "market-unavailable" ? 503 :
        result.code === "stale" || result.code === "source-holding-unavailable" ? 409 : 422;
      return Response.json({ ...result, chainId: 8453, evidence }, { status, headers });
    }
    if (review === "1" || process.env.VERCEL_ENV === "preview") delete result.quote.action;
    return Response.json({ ...result, chainId: 8453, evidence }, { headers });
  });
}

export const HEAD = rejectMarketHead;
