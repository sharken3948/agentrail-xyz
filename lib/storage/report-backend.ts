import type { AtomicStore } from "./atomic";

export const reportGenerationControl = "hosted-reports:control";

export function hostedReportKey(hash: string) {
  return "hosted-reports:blob:" + hash;
}

export type ReportBudget = { maxCount: number; maxBytes: number };
export type BudgetedReportBackend = AtomicStore & {
  putBoundedReport(hash: string, value: string, limits: ReportBudget): Promise<"saved" | "exists" | "full" | "paused">;
};
