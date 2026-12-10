import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { updateRecord, type AtomicStore } from "../storage/atomic";
import { reportHashPattern } from "./contract";

export const generationLeaseMs = 45_000;
const keyedRetentionMs = 24 * 60 * 60_000;
const unkeyedRetentionMs = 60_000;
export const idempotencyKeyPattern = /^[A-Za-z0-9._~-]{8,128}$/;
export const digestKey = (value: string) => createHash("sha256").update(value).digest("hex");

type RecordState =
  | { fingerprint: string; state: "running"; id: string; until: number }
  | { fingerprint: string; state: "complete"; hash: string }
  | { fingerprint: string; state: "failed" };
type Seen = { status: "conflict" | "pending" | "available" } | { status: "replay"; hash: string };

function readState(value: unknown): RecordState | null {
  if (value === null) return null;
  const row = value as RecordState;
  if (!row || typeof row.fingerprint !== "string" || (row.state !== "failed" &&
      !(row.state === "complete" && typeof row.hash === "string" && reportHashPattern.test(row.hash)) &&
      !(row.state === "running" && typeof row.id === "string" && Number.isSafeInteger(row.until)))) {
    throw new Error("Invalid generation record.");
  }
  return row;
}

function disposition(row: RecordState | null, fingerprint: string, now: number, keyed: boolean): Seen {
  if (!row) return { status: "available" };
  if (row.fingerprint !== fingerprint) return { status: "conflict" };
  if (row.state === "running" && row.until > now) return { status: "pending" };
  if (keyed && row.state === "complete") return { status: "replay", hash: row.hash };
  return { status: "available" };
}

export function createGenerationRecords(backend: AtomicStore) {
  const keyFor = (clientKey: string) => "generation-key:" + digestKey(clientKey);
  return {
    async lookup(clientKey: string, fingerprint: string) {
      const { value, time } = await backend.read(keyFor(clientKey));
      return disposition(readState(value === null ? null : JSON.parse(value)), fingerprint, time, true);
    },
    async acquire(fingerprint: string, clientKey: string | null) {
      const query = "generation-query:" + fingerprint;
      const keyed = clientKey === null ? null : keyFor(clientKey);
      const id = randomUUID();
      async function reserve(key: string, retention: number, explicit: boolean, deadline?: number) {
        return updateRecord<Seen | { status: "started"; until: number }>(backend, key, (value, now) => {
          const existing = disposition(readState(value), fingerprint, now, explicit);
          if (existing.status !== "available") return { result: existing };
          const until = deadline ?? now + generationLeaseMs;
          if (until <= now) return { result: { status: "pending" } };
          return { result: { status: "started", until }, value: { fingerprint, state: "running", id, until }, ttlMs: retention, before: until };
        });
      }
      async function finish(key: string, retention: number, hash: string | null) {
        return updateRecord(backend, key, (value, now) => {
          const current = readState(value);
          if (current?.state !== "running" || current.id !== id || current.until <= now) return { result: false };
          return { result: true, value: hash === null ? { fingerprint, state: "failed" } : { fingerprint, state: "complete", hash },
            ttlMs: retention, before: current.until };
        });
      }

      const result = await reserve(query, unkeyedRetentionMs, false);
      if (result.status !== "started") return result;
      if (keyed) {
        // An ambiguous reservation leaves the lease in place until expiration.
        const slot = await reserve(keyed, keyedRetentionMs, true, result.until);
        if (slot.status !== "started") {
          await finish(query, unkeyedRetentionMs, null);
          return slot;
        }
      }
      return {
        status: "started" as const,
        async active() {
          const { time, value } = await backend.read(query);
          const record = readState(value === null ? null : JSON.parse(value));
          return record?.state === "running" && record.id === id && record.until > time;
        },
        async finish(hash: string | null) {
          const committed = keyed ? await finish(keyed, keyedRetentionMs, hash) : true;
          const released = await finish(query, unkeyedRetentionMs, hash);
          return keyed ? committed : released;
        },
      };
    },
  };
}
