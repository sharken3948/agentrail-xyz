import "server-only";

import { createAdmission } from "@/lib/storage/admission";
import { createMemoryStore } from "@/lib/storage/atomic";
import { copyPreviewStorageAllowed } from "@/lib/storage/deployment";
import { deployment, pilot } from "@/lib/storage/runtime";
import { createCopyAuth } from "./auth";
import { createStrategies } from "./strategies";
import { monitorClient, monitorLogClient, monitorWallet, readMonitor } from "./monitor";
import { historicalTrader } from "./traders";
import { zeroAddress, type Address } from "viem";
import { createBaseRpc } from "@/lib/base/rpc";
import { withMarketAdmission } from "@/lib/performance/market-admission";
import { configuredMarketClient } from "@/lib/performance/market";
import { quoteCopyExecution } from "@/lib/performance/copy-execution";
import type { CopyQuote } from "@/lib/performance/copy-plan";
import { createTradingAccounts } from "./accounts";
import { createCopyJournal } from "./order-journal";
import { nextSignal, reviewNext, type DeferredReview } from "./engine";
import { forkPolicyAbi, processForkSignal, type CopyTransport } from "./fork-authorization";
import { pilotBalance } from "./pilot-executor";
import { aerodromeSlipstream } from "@/lib/b20/venues";
import { executionBusy, type StrategyRecord } from "./model";
import { createOwnerReceipts } from "./owner-receipts";
import { copyAdmissionLimits, finalityLevel, monitorReuseMs } from "./finality";
import { createWorkerLifecycle } from "./worker-lifecycle";
import type { Monitor } from "./monitor";

const front = createMemoryStore();
export const frontAdmission = createAdmission(front, "copy-front", { requestsPerMinute: 140, concurrency: 10, leaseMs: 25_000 });
export const authAdmission = createAdmission(pilot.store, "copy-auth", { requestsPerMinute: 40, requestsPerDay: 1000, concurrency: 4, leaseMs: 15_000 });
// Web and worker build these from the same function and the same AGENTRAIL_FINALITY_LEVEL.
const limits = copyAdmissionLimits();
export const monitorAdmission = createAdmission(pilot.store, "copy-monitor", limits.monitor);
export const accountAdmission = createAdmission(pilot.store, "copy-account", limits.account);
export const userAdmission = (wallet: string) => createAdmission(pilot.store, "copy-user:" + wallet.toLowerCase(),
  { requestsPerMinute: 30, concurrency: 3, leaseMs: 25_000 })();
export const copyAuth = createCopyAuth(pilot.store);
export const strategies = createStrategies(pilot.store);
export const tradingAccounts = createTradingAccounts(pilot.store);
export const ownerReceipts = createOwnerReceipts(pilot.store);
export const workerLifecycle = createWorkerLifecycle(pilot.store);
export const copyJournal = createCopyJournal(pilot.store);
export const getMonitor = (wallet: string) => copyPreviewStorageAllowed(deployment)
  ? readMonitor(pilot.store, wallet).catch(() => null) : Promise.resolve(null);

export async function eligibleTrader(wallet: Address) {
  const historical = historicalTrader(wallet);
  if (historical) return historical;
  const monitored = await getMonitor(wallet);
  return monitored?.trades.length && ["checked", "catching-up"].includes(monitored.status) ?
    { wallet: wallet.toLowerCase(), agentIds: [monitored.agentId] } : null;
}

export async function refreshCopySource(target: Address, id: string, current: Monitor | null, recoverGap = false,
  registrationBlock?: bigint) {
  if (current && Date.now() - current.checkedAt < monitorReuseMs() &&
      (current.status === "checked" || current.status === "catching-up" && !recoverGap)) {
    return { status: current.status, monitor: current } as const;
  }
  const signal = AbortSignal.timeout(18_000);
  const client = monitorClient(signal);
  if (!client) return { status: "unavailable" } as const;
  const slot = await monitorAdmission();
  if (!slot.release) return { status: "rate-limited", retry: slot.retry } as const;
  try {
    const result = await monitorWallet(pilot.store, target, id, client, signal, monitorLogClient(signal), registrationBlock);
    // Say why the checkpoint did not advance instead of returning silently.
    if (!["checked", "catching-up", "unchanged"].includes(result.status)) {
      console.log("Copy source monitor did not advance", { source: target.toLowerCase(), status: result.status,
        ...("reason" in result && { reason: result.reason }), through: current?.through ?? null, finality: finalityLevel() });
    }
    return result;
  } finally { await slot.release().catch(() => {}); }
}

export async function reviewCopySignal(owner: Address, record: StrategyRecord, source: Monitor | null) {
  if (executionBusy(record.execution) || !nextSignal(record, source)) return null;
  const slot = await accountAdmission();
  if (!slot.release) return null;
  try {
    const signal = AbortSignal.timeout(12_000);
    const rpc = monitorClient(signal) ?? createBaseRpc(signal);
    return await reviewNext(strategies, owner, record, source, {
      rpc,
      account: async token => {
        const account = await tradingAccounts.reviewBalance(owner, token, rpc);
        // Leave delegated accounts to the configured worker without consuming a signal.
        if (account?.state === "additional-owners") throw new Error("Delegated account review is handled by the pilot worker.");
        return account;
      },
      quote: copyQuote,
    });
  } finally { await slot.release().catch(() => {}); }
}

async function copyQuote(token: Address, size: bigint, sell: boolean,
  policyMarket?: { pool: Address; router: Address }) {
  const response = await withMarketAdmission(async () => {
    const client = configuredMarketClient();
    return client ? Response.json(await quoteCopyExecution(client, token, size, sell, null, null, undefined, "aerodrome", policyMarket))
      : new Response(null, { status: 503 });
  });
  return response.ok ? response.json() as Promise<{ quote: CopyQuote } | { code: string; error: string }> : null;
}

export async function runPilotCopy(owner: Address, source: Monitor | null, policy: Address, executor: Address,
  prepare: NonNullable<CopyTransport["prepare"]>, onDeferred?: (review: DeferredReview) => void,
  guard?: (revision: number, grantVersion: bigint) => Promise<void>) {
  const stored = await tradingAccounts.read(owner);
  if (!stored) return null;
  const slot = await accountAdmission();
  if (!slot.release) return null;
  try {
    const signal = AbortSignal.timeout(18_000);
    const rpc = monitorClient(signal);
    if (!rpc) throw new Error("The copy worker needs a Base RPC.");
    const { account } = stored;
    return await processForkSignal({ rpc, logRpc: monitorLogClient(signal), prepare },
      { account, executor, policy, strategies, journal: copyJournal, guard }, source, {
        rpc,
        onDeferred,
        account: token => pilotBalance(rpc, account, policy, executor, token),
        quote: async (token, size, sell) => {
          const [pool] = await rpc.readContract({ address: policy, abi: forkPolicyAbi, functionName: "market", args: [token] });
          if (pool === zeroAddress) return { code: "unsupported-route", error: "The pilot policy does not authorize this token." };
          return copyQuote(token, size, sell, { pool, router: aerodromeSlipstream[2].router });
        },
      });
  } finally { await slot.release().catch(() => {}); }
}
