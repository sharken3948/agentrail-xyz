import "server-only";

import { updateRecord, type AtomicStore } from "./atomic";
import { reportGenerationControl } from "./report-backend";

const dayMs = 24 * 60 * 60_000;

export async function reportGenerationOpen(store: AtomicStore) {
  return (await store.read(reportGenerationControl)).value === "open";
}

export function createDailyReportBudget(store: AtomicStore, maximum: number) {
  return () => updateRecord(store, "budget:daily-report-generation", (current, time) => {
    const day = Math.floor(time / dayMs);
    const record = current as { day: number; used: number } | null;
    if (record !== null && (!Number.isSafeInteger(record.day) || !Number.isSafeInteger(record.used) ||
        record.used < 0 || record.day > day)) throw new Error("Invalid daily report budget.");
    const used = record?.day === day ? record.used : 0;
    const remaining = (day + 1) * dayMs - time;
    if (used >= maximum) return { result: Math.ceil(remaining / 1_000) };
    return { result: null, value: { day, used: used + 1 }, ttlMs: remaining, before: time + remaining };
  });
}
