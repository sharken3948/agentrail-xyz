import "server-only";

import { mediaType, readInputs } from "../http/bounded-request";
import { isRecord } from "../identity/profile";
import { createAdmission } from "./admission";
import type { AtomicStore } from "./atomic";
import type { DeploymentConfig } from "./deployment";
import { ingressFailure, pilotSession } from "./ingress";
import { publicIngressAllowed } from "./request-boundary";

export function createPilotSessionHandler(config: DeploymentConfig, store: AtomicStore) {
  const failed = createAdmission(store, "pilot-session:failed", { requestsPerMinute: 30, concurrency: 3, leaseMs: 10_000 });

  return async (request: Request) => {
    if (config.kind !== "hosted" || !config.pilotKeys.size ||
        !publicIngressAllowed(request.headers, config) || request.headers.get("origin") !== config.origin) {
      return ingressFailure(403, "PILOT_ACCESS_REQUIRED", "Pilot sign-in is unavailable.");
    }
    if (mediaType(request) !== "application/x-www-form-urlencoded") {
      return ingressFailure(415, "PILOT_INVALID_INPUT", "Submit the pilot sign-in form.");
    }

    // Classify with a small, time-bounded form read and local key comparison.
    // Only a proven credential can enter its principal's session quota.
    const input = await readInputs(request, 512, 2_000, true);
    const session = "value" in input && isRecord(input.value) && typeof input.value.credential === "string" ?
      pilotSession(input.value.credential, config) : null;
    const admit = session ? createAdmission(store, "pilot-session:issued:" + session.principal,
      { requestsPerMinute: 6, concurrency: 2, leaseMs: 10_000 }) : failed;
    const slot = await admit().catch(() => null);
    if (!slot) return ingressFailure(503, "PILOT_UNAVAILABLE", "Pilot admission is unavailable.");
    if (!slot.release) return ingressFailure(429, "PILOT_RATE_LIMITED", "Pilot limit reached.", slot.retry);
    try {
      if ("status" in input) return ingressFailure(input.status, "PILOT_INVALID_INPUT", "Invalid pilot sign-in input.");
      if (!session) return ingressFailure(403, "PILOT_ACCESS_REQUIRED", "Invalid pilot credential.");
      return new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie": session.cookie, "Cache-Control": "no-store" } });
    } finally {
      await slot.release().catch(() => {});
    }
  };
}
