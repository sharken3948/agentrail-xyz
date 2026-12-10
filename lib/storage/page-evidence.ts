import "server-only";

import { headers } from "next/headers";
import { createAdmission } from "./admission";
import type { AtomicStore } from "./atomic";
import type { BetaFeatures, DeploymentConfig } from "./deployment";
import { admitPilot, pilotAuthorization } from "./ingress";
import { deployment, pilot } from "./runtime";

const admit = createAdmission(pilot.store, "page-base-read", { requestsPerMinute: 30, concurrency: 3, leaseMs: 22_000 });
const admitProfile = createAdmission(pilot.store, "page-profile-read", { requestsPerMinute: 60, concurrency: 4, leaseMs: 12_000 });

export async function withPageWork<T, F>(requestHeaders: Pick<Headers, "get" | "has">, feature: keyof BetaFeatures,
  admission: typeof admit, work: () => Promise<T>, unavailable: F, config: DeploymentConfig = deployment, store: AtomicStore = pilot.store): Promise<T | F> {
  const authorization = pilotAuthorization(requestHeaders, config);
  if (!authorization?.features[feature]) return unavailable;
  const caller = config.kind === "hosted" ? await admitPilot(authorization.principal, store).catch(() => null) : null;
  if (config.kind === "hosted" && !caller?.release) return unavailable;
  try {
    const ticket = await admission();
    if (!ticket.release) return unavailable;
    try { return await work(); }
    finally { await ticket.release().catch(() => {}); }
  } catch { return unavailable; }
  finally { await caller?.release?.().catch(() => {}); }
}

export async function withPageEvidence<T, F>(work: () => Promise<T>, unavailable: F): Promise<T | F> {
  return deployment.features.liveScans ? withPageWork(await headers(), "liveScans", admit, work, unavailable) : unavailable;
}

export async function withPublishedProfile<T, F>(work: () => Promise<T>, unavailable: F): Promise<T | F> {
  return deployment.features.identityPublication ? withPageWork(await headers(), "identityPublication", admitProfile, work, unavailable) : unavailable;
}
