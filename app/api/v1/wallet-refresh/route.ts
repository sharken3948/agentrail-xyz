import { createRefreshRoute } from "@/lib/wallet-refresh/route";
import { hostedWalletRefreshAccess, refreshRuntime } from "@/lib/wallet-refresh/runtime";

export const runtime = "nodejs";
export const maxDuration = 15;

function route() {
  const settings = refreshRuntime();
  return settings && createRefreshRoute({ jobs: settings.jobs, origin: settings.origin, checkout: settings.checkout, hosted: hostedWalletRefreshAccess });
}

export async function GET(request: Request) {
  return route()?.GET(request) ?? new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  return route()?.POST(request) ?? new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });
}

export function HEAD() {
  return new Response(null, { status: 405, headers: { Allow: "GET, POST", "Cache-Control": "no-store" } });
}
