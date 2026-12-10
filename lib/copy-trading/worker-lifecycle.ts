import "server-only";

import { randomUUID } from "node:crypto";
import type { Address } from "viem";
import { copyPreviewStorageAllowed, copyProductionStorageAllowed, type DeploymentConfig } from "@/lib/storage/deployment";
import { updateRecord, type AtomicStore } from "@/lib/storage/atomic";
import { CopyCheckError } from "./checks";
import type { createStrategies } from "./strategies";
import type { CopyExecution } from "./model";
import { deployedCopyPolicy } from "@/lib/b20/copy-release";

type Env = Record<string, string | undefined>;
type WorkerIdentity = { sha256: string; executor: Address; policyHash: string };
export type WorkerSlot = { owner: Address; revision: number; reservedAt: number };
const queueKey = "copy-web-owners:v1";
const heartbeatKey = "copy-web-heartbeat:v1";
const leaseKey = "copy-web-worker-lease:v1";
const leaseMs = 90_000;
export const workerSlots = 4;
const heartbeatMs = 180_000;

export function copyWebEnabled(config: DeploymentConfig, env: Env = process.env) {
  if (env.AGENTRAIL_COPY_WEB !== "1" || config.kind !== "hosted") return false;
  // Production requires an explicit second opt-in and the pinned production database.
  if (env.VERCEL_ENV === "production" || env.VERCEL_TARGET_ENV === "production") {
    return env.AGENTRAIL_COPY_WEB_PRODUCTION === "1" && copyProductionStorageAllowed(config, env);
  }
  return copyPreviewStorageAllowed(config, { ...env, VERCEL_ENV: "preview" });
}

export function copyWorkerIdentity(env: Env = process.env): WorkerIdentity | null {
  const sha256 = env.AGENTRAIL_COPY_WORKER_SHA256 ?? "";
  return /^[a-f0-9]{64}$/.test(sha256) ?
    { sha256, executor: deployedCopyPolicy.executor, policyHash: deployedCopyPolicy.runtimeHash } : null;
}

export function createWorkerLifecycle(store: AtomicStore) {
  return {
    async ready(identity: WorkerIdentity) {
      const { value } = await store.read(heartbeatKey);
      if (!value) return false;
      const observed = JSON.parse(value) as WorkerIdentity;
      return observed.sha256 === identity.sha256 && observed.executor === identity.executor && observed.policyHash === identity.policyHash;
    },
    async slots(): Promise<WorkerSlot[]> {
      const { value } = await store.read(queueKey);
      return value ? JSON.parse(value) as WorkerSlot[] : [];
    },
    // Every execution slot is held by another owner, so a new Start cannot be queued.
    async full(owner: Address) {
      const slots = await this.slots();
      return slots.length >= workerSlots && !slots.some(slot => slot.owner.toLowerCase() === owner.toLowerCase());
    },
    reserve(owner: Address, revision: number) {
      return updateRecord<boolean>(store, queueKey, (value, time) => {
        const slots = (value as WorkerSlot[] | null) ?? [];
        if (slots.length >= workerSlots || slots.some(slot => slot.owner.toLowerCase() === owner.toLowerCase())) return { result: false };
        return { result: true, value: [...slots, { owner, revision, reservedAt: time }] };
      });
    },
    release(owner: Address, revision: number) {
      return updateRecord(store, queueKey, value => {
        const slots = (value as WorkerSlot[] | null) ?? [];
        return { result: undefined, value: slots.filter(slot => slot.owner.toLowerCase() !== owner.toLowerCase() || slot.revision !== revision) };
      });
    },
    async withLease(identity: WorkerIdentity, run: (isCurrent: () => Promise<boolean>) => Promise<void>) {
      const id = randomUUID();
      if (!await store.swap(leaseKey, null, id, leaseMs)) return false;
      const isCurrent = async () => (await store.read(leaseKey)).value === id;
      try {
        await updateRecord(store, heartbeatKey, () => ({ result: undefined, value: identity, ttlMs: heartbeatMs }));
        await run(isCurrent);
        return true;
      } finally { await store.swap(leaseKey, id, null); }
    },
  };
}

export async function queueOwnerExecution(queue: ReturnType<typeof createWorkerLifecycle>, strategies: ReturnType<typeof createStrategies>,
  owner: Address, revision: number, grant: Pick<CopyExecution, "grantVersion" | "expiresAt">) {
  if (!await queue.reserve(owner, revision + 1)) return null;
  // The reservation precedes the owner CAS, so a committed request remains discoverable after a crash.
  const started = await strategies.startExecution(owner, revision, grant);
  if (!started) await queue.release(owner, revision + 1);
  return started;
}

export async function guardOwnerExecution(owner: Address, revision: number, grantVersion: bigint, isCurrent: () => Promise<boolean>,
  read: ReturnType<typeof createStrategies>["read"], now = Date.now) {
  const record = await read(owner);
  const execution = record?.execution;
  if (execution?.status !== "running" || record?.strategy.revision !== revision ||
      execution.revision !== revision || execution.grantVersion !== String(grantVersion) || !await isCurrent()) {
    throw new CopyCheckError("strategy-changed");
  }
  if (execution.expiresAt <= now()) throw new CopyCheckError("grant-expired");
}
