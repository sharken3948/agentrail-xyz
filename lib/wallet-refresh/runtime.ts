import "server-only";

import { join } from "node:path";
import { walletSnapshot } from "../performance/local-snapshot";
import { pilotPrincipal } from "../storage/ingress";
import { walletRefreshStagingAllowed } from "../storage/deployment";
import { deployment, localDataDir, pilot } from "../storage/runtime";
import { createRefreshJobs, hourTrialSpan, span, type QueueStore } from "./jobs";
import { localRefreshStore } from "./local-store";
import { localRefreshSettlement, pilotCandidate, readOnlyCdpRefresh } from "./settlement";

const hostedConfig = deployment.kind === "hosted" ? deployment : null;
export const hostedWalletRefreshAccess = hostedConfig ? {
  canReadWallet: (wallet: string) => Boolean(walletSnapshot.lookup(wallet)?.performance),
  authorize: (headers: Pick<Headers, "get" | "has">) => {
    const principal = pilotPrincipal(headers, hostedConfig);
    return Boolean(principal && hostedConfig.pilotKeys.get(principal)?.capabilities.includes("reportGeneration"));
  },
} : undefined;

const historicalFixtureWallet = "0x3e1fe6c4e81b9f59912b0b9074e71dd2f1a61919";

function prepareMock(store: QueueStore, origin: string, requestsPerMinute: number) {
  const scope = process.env.AGENTRAIL_WALLET_REFRESH_SCOPE ?? "standard";
  if (scope !== "standard" && scope !== "hour-trial") throw new Error("Invalid mock refresh scope.");
  const jobs = createRefreshJobs(store, scope === "hour-trial" ? hourTrialSpan : span);
  const payments = localRefreshSettlement(store, jobs, origin,
    process.env.AGENTRAIL_WALLET_REFRESH_PILOT_UNITS ?? pilotCandidate);
  const reportEnabled = process.env.AGENTRAIL_WALLET_REPORT_MOCK === "1";
  const fixture = process.env.AGENTRAIL_WALLET_REPORT_FIXTURE === "1";
  if (fixture && !reportEnabled) throw new Error("Historical replay requires mock report checkout.");
  const amount = process.env.AGENTRAIL_WALLET_REPORT_PILOT_UNITS ?? pilotCandidate;
  if (reportEnabled && !/^[1-9]\d{0,13}$/.test(amount)) throw new Error("Invalid report pilot USDC amount.");
  const report = reportEnabled ? { amount, fixtureWallet: fixture ? historicalFixtureWallet : undefined } : null;
  return { jobs, checkout: { ...payments, requestsPerMinute }, payments, origin, report };
}

function configure() {
  const mode = process.env.AGENTRAIL_WALLET_REFRESH_MODE ?? "off";
  if (mode === "off") return null;
  if (mode === "read" || mode === "staging-mock") {
    if (deployment.kind !== "hosted" || pilot.mode !== "shared") throw new Error("Refresh requires hosted storage.");
    if (mode === "read") {
      const jobs = createRefreshJobs(pilot.store);
      const payments = process.env.AGENTRAIL_WALLET_REFRESH_OPERATOR === "1" ?
        readOnlyCdpRefresh(pilot.store, jobs, deployment.origin, process.env) : null;
      return { jobs, checkout: null, payments, origin: deployment.origin, report: null };
    }
    if (!walletRefreshStagingAllowed()) {
      throw new Error("Mock staging checkout requires explicit opt-in, a staging namespace, and live x402 disabled.");
    }
    return prepareMock(pilot.store, deployment.origin, 12);
  }
  if (mode !== "mock" || deployment.kind !== "local" ||
      process.env.AGENTRAIL_X402_LIVE_ENABLED === "true" || process.env.VERCEL_ENV) {
    throw new Error("Wallet refresh checkout is limited to approved mock environments.");
  }
  const origin = process.env.AGENTRAIL_ORIGIN ?? "http://127.0.0.1:3000";
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin) || new URL(origin).origin !== origin) {
    throw new Error("Wallet refresh requires a loopback origin.");
  }
  const store = localRefreshStore(process.env.AGENTRAIL_WALLET_REFRESH_SQLITE ??
    join(localDataDir, "data", "wallet-refresh-phase4a", "web.sqlite"));
  return prepareMock(store, origin, 40);
}

const shared = globalThis as typeof globalThis & { agentrailRefresh?: NonNullable<ReturnType<typeof configure>> };
export function refreshRuntime() {
  return shared.agentrailRefresh ?? (shared.agentrailRefresh = configure() ?? undefined) ?? null;
}
