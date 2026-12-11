import { updateRecord, type AtomicStore } from "@/lib/storage/atomic";
import type { Monitor } from "./monitor";

// Preparing a trader before Start: one fresh 10,000-block source scan through the existing monitor path, guarded so
// repeated clicks or visitors cannot repeat it. Web only; the worker never calls this.
export const prepareLimits = {
  // One check per trader at a time. A check runs in one request (18 s scan timeout), so a lease older than this is stale.
  checkingMs: 90_000,
  // A trader that cannot be followed (too dense, incomplete, identity changed, gap) is not scanned again for 6 hours.
  failureMs: 6 * 3_600_000,
  // Busy or unavailable Base reads can be retried sooner.
  transientMs: 15 * 60_000,
  // Hard cap on prepare scans per UTC day across all traders and visitors (the web share of the shared budget is 96).
  perDay: 60,
} as const;

export type PrepareCode = "ready" | "no-nvda-trades" | "not-listed" | "too-dense" | "incomplete" | "identity-changed" | "gap"
  | "busy" | "unavailable" | "check-in-progress" | "daily-limit" | "failed";
export type PrepareResult = { code: PrepareCode; retryAt?: number; cached?: boolean; monitor?: Monitor };
type Attempt = { status: "checking" | PrepareCode; at: number };

const permanent = new Set<PrepareCode>(["too-dense", "incomplete", "identity-changed", "gap"]);
const attemptKey = (wallet: string) => "copy-trader-prepare:v1:" + wallet.toLowerCase();
const dayKey = (now: number) => "copy-trader-prepare-day:v1:" + new Date(now).toISOString().slice(0, 10);
const cooldown = (code: PrepareCode) => permanent.has(code) ? prepareLimits.failureMs : prepareLimits.transientMs;
const nextUtcDay = (now: number) => (Math.floor(now / 86_400_000) + 1) * 86_400_000;

// Map a monitor scan status (monitorWallet / refreshCopySource) to a prepare outcome.
export function scanOutcome(status: string): PrepareCode {
  if (status === "checked") return "ready";
  if (status === "too-dense" || status === "incomplete" || status === "identity-changed" || status === "gap") return status;
  if (status === "different-identity") return "identity-changed";
  if (status === "rate-limited") return "busy";
  if (status === "unavailable" || status === "catching-up" || status === "unchanged") return "unavailable";
  return "failed";
}

export async function prepareTrader(store: AtomicStore, wallet: string, input: {
  listed: boolean; nvdaTrades: number; current: Monitor | null; scan(): Promise<{ status: string; monitor?: Monitor | null }>; now?: number;
}): Promise<PrepareResult> {
  const now = input.now ?? Date.now();
  if (!input.listed) return { code: "not-listed" };
  if (input.nvdaTrades === 0) return { code: "no-nvda-trades" };
  // An existing checked record is reused as is: no scan.
  if (input.current?.status === "checked") return { code: "ready", monitor: input.current };

  const lease = await updateRecord<{ ok: true } | { ok: false; prior: Attempt }>(store, attemptKey(wallet), value => {
    const prior = value as Attempt | null;
    if (prior?.status === "checking" && now - prior.at < prepareLimits.checkingMs) return { result: { ok: false, prior } };
    if (prior && prior.status !== "checking" && prior.status !== "ready" && now - prior.at < cooldown(prior.status)) return { result: { ok: false, prior } };
    return { result: { ok: true }, value: { status: "checking", at: now }, ttlMs: prepareLimits.failureMs };
  });
  if (!lease.ok) {
    const { prior } = lease;
    return prior.status === "checking" ? { code: "check-in-progress", retryAt: prior.at + prepareLimits.checkingMs }
      : { code: prior.status as PrepareCode, retryAt: prior.at + cooldown(prior.status as PrepareCode), cached: true };
  }
  const finish = async (code: PrepareCode, at = now) => {
    await updateRecord(store, attemptKey(wallet), () => ({ result: null, value: { status: code, at }, ttlMs: prepareLimits.failureMs }));
  };

  const admitted = await updateRecord<boolean>(store, dayKey(now), value => {
    const used = typeof value === "number" ? value : 0;
    return used >= prepareLimits.perDay ? { result: false } : { result: true, value: used + 1, ttlMs: 2 * 86_400_000 };
  });
  if (!admitted) {
    // Release the lease without a cooldown: the daily cap, not this trader, stopped the check.
    await updateRecord(store, attemptKey(wallet), () => ({ result: null, value: null }));
    return { code: "daily-limit", retryAt: nextUtcDay(now) };
  }

  let result: { status: string; monitor?: Monitor | null };
  try { result = await input.scan(); } catch { result = { status: "failed" }; }
  const code = result.monitor?.status === "checked" ? "ready" : scanOutcome(result.status);
  await finish(code);
  return code === "ready" && result.monitor ? { code, monitor: result.monitor } : { code, retryAt: now + cooldown(code) };
}
