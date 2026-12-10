import "server-only";

import type { Address, Hash } from "viem";
import { updateRecord, type AtomicStore } from "@/lib/storage/atomic";
import { reconcileCopyReceipt, type SubmittedCopy } from "./receipts";

type Intent = Omit<SubmittedCopy, "hash" | "maximumIn" | "minimumOut"> & {
  maximumIn: string; minimumOut: string; preparedAtBlock: string;
};
type Outcome = Awaited<ReturnType<typeof reconcileCopyReceipt>>;
export type CopyOrder =
  | { status: "awaiting-submission"; intent: Intent }
  | { status: "submitted" | "unverified"; intent: Intent; hash: Hash }
  | { status: "confirmed"; intent: Intent; hash: Hash; outcome: Extract<Outcome, { status: "confirmed" }> }
  | { status: "failed"; intent: Intent; hash: Hash };
export type CopyOrderStatus = {
  id: string; status: CopyOrder["status"]; hash: Hash | null;
  settlement: { inputRaw: string; outputRaw: string; blockHash: Hash } | null;
};

// Outlives the longest grant the policy accepts (7 days).
const grantOrdersTtlMs = 8 * 24 * 3600_000;
const grantOrdersKey = (owner: Address, account: Address, grantVersion: bigint) =>
  "copy-grant-orders:v1:" + owner.toLowerCase() + ":" + account.toLowerCase() + ":" + grantVersion;

export function createCopyJournal(store: AtomicStore) {
  const key = (owner: Address, signal: string) => "copy-order:v1:" + owner.toLowerCase() + ":" + signal;
  const read = async (owner: Address, signal: string): Promise<CopyOrder | null> => {
    const { value } = await store.read(key(owner, signal));
    return value ? JSON.parse(value) as CopyOrder : null;
  };
  return {
    read,
    async confirmed(owner: Address, signals: readonly string[]) {
      const confirmed: Extract<CopyOrder, { status: "confirmed" }>[] = [];
      for (const id of [...new Set(signals)].slice(0, 8)) {
        const order = await read(owner, id);
        if (order?.status === "confirmed") confirmed.push(order);
      }
      return confirmed;
    },
    async statuses(owner: Address, signals: readonly string[]): Promise<CopyOrderStatus[]> {
      const result: CopyOrderStatus[] = [];
      for (const id of [...new Set(signals)].slice(0, 8)) {
        const order = await read(owner, id);
        if (order) result.push({ id, status: order.status, hash: "hash" in order ? order.hash : null,
          settlement: order.status === "confirmed" ? {
            inputRaw: order.outcome.inputRaw, outputRaw: order.outcome.outputRaw, blockHash: order.outcome.blockHash,
          } : null });
      }
      return result;
    },
    claim(owner: Address, signal: string, intent: Intent) {
      return updateRecord<boolean>(store, key(owner, signal), value => value
        ? { result: false }
        : { result: true, value: { status: "awaiting-submission", intent } });
    },
    // Counts executor orders per grant version against the prepaid fee. A retried signal keeps its slot.
    reserveGrantOrder(owner: Address, account: Address, grantVersion: bigint, signal: string, limit: number) {
      return updateRecord<boolean>(store, grantOrdersKey(owner, account, grantVersion), value => {
        const ids = value as string[] | null ?? [];
        if (ids.includes(signal)) return { result: true };
        return ids.length >= limit ? { result: false } : { result: true, value: [...ids, signal], ttlMs: grantOrdersTtlMs };
      });
    },
    releaseGrantOrder(owner: Address, account: Address, grantVersion: bigint, signal: string) {
      return updateRecord<void>(store, grantOrdersKey(owner, account, grantVersion), value => {
        const ids = value as string[] | null ?? [];
        return ids.includes(signal) ? { result: undefined, value: ids.filter(id => id !== signal), ttlMs: grantOrdersTtlMs } : { result: undefined };
      });
    },
    releaseUnsent(owner: Address, signal: string, intent: Intent, hash?: Hash) {
      const expected = hash ? { status: "submitted", intent, hash } : { status: "awaiting-submission", intent };
      return store.swap(key(owner, signal), JSON.stringify(expected), null);
    },
    saveHash(owner: Address, signal: string, hash: Hash) {
      return updateRecord<boolean>(store, key(owner, signal), value => {
        const order = value as CopyOrder | null;
        if (!order) throw new Error("Copy order reservation missing.");
        return order.status === "awaiting-submission"
          ? { result: true, value: { ...order, status: "submitted", hash } }
          : { result: order.hash === hash };
      });
    },
    async reconcile(owner: Address, signal: string, rpc: Parameters<typeof reconcileCopyReceipt>[0]) {
      const order = await read(owner, signal);
      if (order?.status !== "submitted" && order?.status !== "unverified") return order;
      const outcome = await reconcileCopyReceipt(rpc, {
        ...order.intent, hash: order.hash, maximumIn: BigInt(order.intent.maximumIn),
        minimumOut: BigInt(order.intent.minimumOut),
      });
      if (outcome.status === "pending") return order;
      return updateRecord<CopyOrder | null>(store, key(owner, signal), value => {
        const current = value as CopyOrder | null;
        if ((current?.status !== "submitted" && current?.status !== "unverified") || current.hash !== order.hash) return { result: current };
        const completed: CopyOrder = outcome.status === "confirmed"
          ? { ...current, status: "confirmed", outcome }
          : { ...current, status: outcome.status };
        return { result: completed, value: completed };
      });
    },
  };
}
