import "server-only";

import { createAdmission } from "@/lib/storage/admission";
import { createMemoryStore, type AtomicStore } from "@/lib/storage/atomic";
import { pilot } from "@/lib/storage/runtime";

const runtime = globalThis as typeof globalThis & { agentrailMarketAdmission?: AtomicStore };
const store = runtime.agentrailMarketAdmission ??= createMemoryStore();

export const marketRequestsPerDay = 300;

export function marketAdmission(backend = pilot.store, local = store) {
  const front = createAdmission(local, "b20-market-front", { requestsPerMinute: 24, concurrency: 2, leaseMs: 22_000 });
  const admit = createAdmission(backend, "b20-market:v2", { requestsPerMinute: 12,
    requestsPerDay: marketRequestsPerDay, concurrency: 2, leaseMs: 22_000 });
  let retryAt = 0;
  function unavailable(retry: number, status = 429) {
    return Response.json({ code: status === 429 ? "market-rate-limited" : "market-unavailable",
      error: status === 429 ? "Market request limit reached. Try again after the retry interval." : "Market admission is unavailable." }, {
      status, headers: { "Cache-Control": "no-store", "Retry-After": String(retry) },
    });
  }
  return async (work: () => Promise<Response>) => {
    const retry = Math.ceil((retryAt - Date.now()) / 1000);
    if (retry > 0) return unavailable(retry);
    const preflight = await front();
    if (!preflight.release) return unavailable(preflight.retry);
    try {
      const slot = await admit().catch(() => null);
      if (!slot) return unavailable(5, 503);
      if (!slot.release) {
        // An upstream quota rejection is shared. Keep its retry deadline to avoid repeated DB reads.
        if (slot.retry > 5) retryAt = Date.now() + slot.retry * 1000;
        return unavailable(slot.retry);
      }
      try { return await work(); }
      finally { await slot.release().catch(() => {}); }
    } finally { await preflight.release(); }
  };
}

export const withMarketAdmission = marketAdmission();

export function rejectMarketHead() {
  return new Response(null, { status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } });
}
