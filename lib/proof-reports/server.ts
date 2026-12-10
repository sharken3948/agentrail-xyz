import "server-only";

import type { Address } from "viem";
import { createBaseRpc } from "../base/rpc";
import { assembleAgentProfile } from "../identity/profile";
import { profileStore } from "../identity/profile-store";
import { parseAgentId, queryIdentity } from "../identity/registry";
import { trustedProfileOrigin } from "../identity/wallet-ownership";
import { lookupAuditedPerformance } from "../performance/audit";
import type { AuditSelection } from "../performance/analytics";
import { lookupWalletPerformance, performanceBounds } from "../performance/server";
import { generateProofReport } from "./report";
import { deployment } from "../storage/runtime";

export type GenerateReportInput = {
  wallet: Address;
  source: "audit" | "live";
  bounds: NonNullable<ReturnType<typeof performanceBounds>>;
  auditSelection?: AuditSelection;
  agentId: string | null;
  includeIdentity: boolean;
};

export async function generateWalletProof(input: GenerateReportInput, host: string | null, allowLive = deployment.features.liveScans) {
  const { wallet, source, bounds, includeIdentity, agentId } = input;
  const origin = includeIdentity ? trustedProfileOrigin(host) : null;
  const storedPromise = origin ? profileStore.read(origin, wallet).catch(() => "unavailable" as const) :
    Promise.resolve(includeIdentity ? "unavailable" as const : null);
  const performancePromise = source === "live" && allowLive ? lookupWalletPerformance(wallet, bounds) : Promise.resolve(null);
  const registryPromise = storedPromise.then(stored => {
    const id = agentId ?? (stored && stored !== "unavailable" ? stored.claim?.agentId : null);
    return !allowLive || !deployment.features.liveScans || parseAgentId(id) === null ? null : queryIdentity(id, createBaseRpc(AbortSignal.timeout(8_000)));
  });
  const [stored, live, registry] = await Promise.all([storedPromise, performancePromise, registryPromise]);
  const performance = source === "audit" ? lookupAuditedPerformance(wallet, input.auditSelection) : live?.status === "ready" ? live.report : null;
  if (!performance) return { status: source === "audit" ? "audit-missing" : live?.status === "invalid-range" ? "invalid-range" : "scan-unavailable" } as const;
  const profile = assembleAgentProfile(wallet, stored, registry, performance);
  const { ownership, claim, registry: association } = profile;
  return { status: "ready", envelope: generateProofReport({
    wallet, observations: performance.observations, scope: performance.scope, generatedAt: new Date().toISOString(),
    identity: includeIdentity || agentId !== null ? { ownership, claim, registry: association } : null,
  }) } as const;
}
