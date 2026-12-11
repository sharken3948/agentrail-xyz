// AGENTRAIL_FINALITY_LEVEL: which Base block the worker and the web app treat as settled.
//   "finalized" (default, also for a missing or unknown value): wait for Base finality, about 15 minutes.
//   "latest": beta instant mode. Use the latest block. The receipt must exist with status success, and the
//   worker re-verifies the source trade receipt right before executing.
// Worker and web read the same variable, so rollback is an env flip.
import type { Hash } from "viem";
import type { createBaseRpc } from "@/lib/base/rpc";

export type FinalityLevel = "finalized" | "latest";
type Rpc = ReturnType<typeof createBaseRpc>;

export function finalityLevel(value = process.env.AGENTRAIL_FINALITY_LEVEL): FinalityLevel {
  return value?.trim().toLowerCase() === "latest" ? "latest" : "finalized";
}

// The block tag that counts as settled for source trades, grants, fees, funding and copy receipts.
export const settledTag = (level = finalityLevel()): FinalityLevel => level;

// Shortest worker cycle per level. The daily budgets below are sized so this cycle can run all day.
export const minCycleMs = (level: FinalityLevel) => level === "latest" ? 15_000 : 120_000;

// Worker cycle: 120 s finalized, 20 s latest. AGENTRAIL_COPY_CYCLE_MS overrides it between the level's
// minimum (120 s finalized, 15 s latest) and 15 min; anything else falls back to the default.
export function copyCycleMs(level = finalityLevel(), value = process.env.AGENTRAIL_COPY_CYCLE_MS) {
  const parsed = Number(value?.trim());
  if (value?.trim() && Number.isSafeInteger(parsed) && parsed >= minCycleMs(level) && parsed <= 900_000) return parsed;
  return level === "latest" ? 20_000 : 120_000;
}

// A source scan younger than this is reused. 60 s today; half a cycle when cycles are shorter.
export const monitorReuseMs = (cycle = copyCycleMs()) => Math.min(60_000, Math.floor(cycle / 2));

// Shared daily admission budgets. The worker uses at most one source scan and one account review per cycle,
// so a day of cycles at the level's shortest cycle, plus 10% for restarts, plus the web app's earlier share
// (96 scans, 300 account reads). Finalized: 720 cycles -> monitor 888, account 1,092. Latest: 5,760 cycles ->
// monitor 6,432, account 7,000 (at least the earlier latest values). Web and worker call the same function
// with the same AGENTRAIL_FINALITY_LEVEL, so they enforce the same limits on the shared counters.
const webShare = { monitor: 96, account: 300 };
export function copyDailyBudgets(level = finalityLevel()) {
  const perDay = Math.ceil(86_400_000 / minCycleMs(level));
  const cycles = perDay + Math.ceil(perDay / 10);
  const monitor = cycles + webShare.monitor, account = cycles + webShare.account;
  return level === "latest" ? { monitor: Math.max(monitor, 6_000), account: Math.max(account, 7_000) } : { monitor, account };
}

// The exact admission settings for the shared copy-monitor and copy-account counters.
export function copyAdmissionLimits(level = finalityLevel()) {
  const budgets = copyDailyBudgets(level);
  return {
    monitor: { requestsPerMinute: 6, requestsPerDay: budgets.monitor, concurrency: 1, leaseMs: 25_000 },
    // Concurrency 6: one page load sends up to three account reads; the worker shares this counter.
    account: { requestsPerMinute: 18, requestsPerDay: budgets.account, concurrency: 6, leaseMs: 10_000 },
  };
}

// Per signed-in wallet. One /copy page load sends about six reads at once, so 8 avoids load-time 429s;
// the per-minute cap is unchanged.
export const copyUserAdmissionLimits = { requestsPerMinute: 30, concurrency: 8, leaseMs: 25_000 } as const;

// Block tag for the displayed account summary and positions. In latest mode owner receipts confirm at the
// latest block, so the summary reads there too; "safe" lags 3 to 6 minutes. Finalized mode is unchanged.
export function accountReadTag(level = finalityLevel()): "latest" | "safe" {
  return level === "latest" ? "latest" : "safe";
}

// Latest mode only: right before executing, the source trade must still be in a successful receipt at its
// block, in the canonical chain, with its swap log. Any failure skips the signal for this cycle.
export async function sourceTradeStillConfirmed(rpc: Rpc, trade: { hash: string; block: number; logIndex: number }) {
  try {
    const receipt = await rpc.getTransactionReceipt({ hash: trade.hash as Hash });
    if (!receipt || receipt.status !== "success" || Number(receipt.blockNumber) !== trade.block) return false;
    const block = await rpc.getBlock({ blockNumber: receipt.blockNumber });
    return Boolean(block?.hash && block.hash === receipt.blockHash &&
      receipt.logs.some(log => !log.removed && log.logIndex === trade.logIndex && log.blockHash === receipt.blockHash));
  } catch { return false; }
}
