import { createRefreshRoute } from "@/lib/wallet-refresh/route";
import { hostedWalletRefreshAccess, refreshRuntime } from "@/lib/wallet-refresh/runtime";

export const runtime = "nodejs";
export const maxDuration = 15;

export async function GET(request: Request) {
  const settings = refreshRuntime();
  return settings ? createRefreshRoute({ ...settings, hosted: hostedWalletRefreshAccess, report: settings.report ?? { amount: "" } }).GET(request) :
    new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const settings = refreshRuntime();
  return settings?.report ? createRefreshRoute({ ...settings, hosted: hostedWalletRefreshAccess, report: settings.report }).POST(request) :
    new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });
}

export function HEAD() {
  return new Response(null, { status: 405, headers: { Allow: "GET, POST", "Cache-Control": "no-store" } });
}
