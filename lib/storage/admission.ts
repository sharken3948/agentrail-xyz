import "server-only";

import { randomUUID } from "node:crypto";
import { updateRecord, type AtomicStore } from "./atomic";

export type Limits = { requestsPerMinute?: number; requestsPerDay?: number; concurrency: number; leaseMs: number };
type Lease = { id: string; expires: number; subject?: string };
type Window = { admitted: number[]; leases: Lease[]; daily?: { day: number; used: number } };
const dayMs = 86_400_000;
type Admission = { retry: number; release?: never } | { retry?: never; release: () => Promise<void> };

function readWindow(value: unknown): Window | null {
  if (value === null) return null;
  const current = value as Window;
  if (!current || !Array.isArray(current.admitted) || !current.admitted.every(Number.isFinite) ||
      !Array.isArray(current.leases) || current.daily !== undefined && (!Number.isSafeInteger(current.daily.day) ||
        !Number.isSafeInteger(current.daily.used) || current.daily.used < 0) || current.leases.some(lease =>
        !lease || !Number.isFinite(lease.expires) || typeof lease.id !== "string")) throw new Error("Invalid admission record.");
  return current;
}

export function createAdmission(store: AtomicStore, operation: string, limits: Limits) {
  const key = "admission:" + operation;
  return async (subject?: string): Promise<Admission> => {
    const id = randomUUID();
    const ttl = Math.max(limits.requestsPerDay === undefined ? 60_000 : dayMs, limits.leaseMs);
    const retry = await updateRecord(store, key, (value, now) => {
      const current = readWindow(value);
      const admitted = current?.admitted.filter(time => now - time < 60_000) ?? [];
      const leases = current?.leases.filter(lease => lease.expires > now) ?? [];
      const day = Math.floor(now / dayMs);
      if (current?.daily && current.daily.day > day) throw new Error("Admission clock moved backwards.");
      const used = current?.daily?.day === day ? current.daily.used : 0;
      if (limits.requestsPerDay !== undefined && used >= limits.requestsPerDay) {
        return { result: Math.max(1, Math.ceil(((day + 1) * dayMs - now) / 1000)) };
      }
      if (limits.requestsPerMinute !== undefined && admitted.length >= limits.requestsPerMinute) {
        return { result: Math.max(1, Math.ceil((admitted[0] + 60_000 - now) / 1000)) };
      }
      if (leases.length >= limits.concurrency || subject !== undefined && leases.some(lease => lease.subject === subject)) {
        return { result: 5 };
      }
      if (limits.requestsPerMinute !== undefined) admitted.push(now);
      leases.push({ id, expires: now + limits.leaseMs, subject });
      return { result: null, value: { admitted, leases, ...(limits.requestsPerDay !== undefined && { daily: { day, used: used + 1 } }) }, ttlMs: ttl, before: now + limits.leaseMs };
    });
    if (retry !== null) return { retry };
    return { async release() {
      await updateRecord(store, key, value => {
        const current = readWindow(value);
        if (!current?.leases.some(lease => lease.id === id)) return { result: undefined };
        return { result: undefined, value: { ...current, leases: current.leases.filter(lease => lease.id !== id) }, ttlMs: ttl };
      });
    } };
  };
}
