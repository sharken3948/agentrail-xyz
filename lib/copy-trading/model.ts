import { parseUsdcBudget } from "@/lib/performance/copy-plan";
import { CopyCheckError, sourceSignalTimeCheck } from "./checks";

export const activationReason = "This preview supports monitoring. Automatic NVDAc copying has run on Base Mainnet through a separate controlled pilot.";
export const fundingDisabledReason = "This preview does not prepare deposits.";
export const maxAllocation = BigInt(1_000_000_000);

export type Strategy = {
  trader: string;
  allocationRaw: string;
  tradeLimitRaw: string;
  status: "draft" | "monitoring" | "paused" | "stopped";
  revision: number;
  updatedAt: number;
};

export type StrategyEvent = { status: Strategy["status"]; time: number; trader: string };
export type CopyDecision = {
  id: string; revision: number; trader: string; hash: string; block: number; logIndex: number;
  side: "BUY" | "SELL"; symbol: string; checkedAt: number;
  status: "eligible" | "rejected"; reason: string;
  quote?: Omit<import("@/lib/performance/copy-plan").CopyQuote, "action">;
};
export type CopyExecution = {
  status: "queued" | "running" | "stopping" | "stopped" | "failed";
  revision: number;
  grantVersion: string;
  expiresAt: number;
  updatedAt: number;
  reason?: string;
};
export const executionBusy = (execution?: CopyExecution) => execution?.status === "queued" ||
  execution?.status === "running" || execution?.status === "stopping";
export type StrategyRecord = { strategy: Strategy; activity: StrategyEvent[]; decisions?: CopyDecision[]; execution?: CopyExecution };

export function reviewQuote(decision: CopyDecision | null | undefined, sourceTimestamp: number | undefined, now: number) {
  const reason = decision?.reason ?? "No fresh verified signal is ready. Check source coverage or retry shortly.";
  if (!decision?.quote) return { quote: null, reason };
  if (sourceTimestamp === undefined) return { quote: null, reason: "The verified source signal is unavailable." };
  const timeCheck = sourceSignalTimeCheck(sourceTimestamp, now);
  if (timeCheck) return { quote: null, reason: new CopyCheckError(timeCheck).message };
  if (now >= decision.quote.expiresAt * 1000) return { quote: null, reason: "The recorded market quote expired." };
  return { quote: decision.quote, reason };
}

export function parseAllocation(allocation: unknown, limit: unknown) {
  if (typeof allocation !== "string" || typeof limit !== "string") return null;
  const a = parseUsdcBudget(allocation);
  const b = parseUsdcBudget(limit);
  if (!a || !b || b > a || a > maxAllocation) return null;
  return { allocationRaw: String(a), tradeLimitRaw: String(b) };
}

export function transition(status: Strategy["status"], action: string): Strategy["status"] | null {
  if (action === "monitor" && (status === "draft" || status === "paused" || status === "monitoring")) return "monitoring";
  if (action === "pause" && (status === "monitoring" || status === "paused")) return "paused";
  if (action === "stop") return "stopped";
  return null;
}
