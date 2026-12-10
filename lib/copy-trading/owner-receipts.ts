import "server-only";

import { decodeEventLog, isAddressEqual, isHash, TransactionNotFoundError, TransactionReceiptNotFoundError, type Address, type Hash } from "viem";
import { copyExecutionFee, deployedCopyPolicy } from "@/lib/b20/copy-release";
import { settlement } from "@/lib/b20/venues";
import type { createBaseRpc } from "@/lib/base/rpc";
import { updateRecord, type AtomicStore } from "@/lib/storage/atomic";
import { accountChainId, fundingAbi, grantAbi, ownerRequestId, type AccountAction, type OwnerReceipt, type UnsignedAccountRequest } from "./account-model";
import { TradingAccountError } from "./accounts";
import { finalityLevel, settledTag } from "./finality";

type Rpc = ReturnType<typeof createBaseRpc>;
type FinalizedHead = () => Promise<{ number: bigint | null }>;
type Entry = OwnerReceipt & { request: UnsignedAccountRequest };
type Record = { prepared: UnsignedAccountRequest[]; entries: Entry[] };
const initial: Record = { prepared: [], entries: [] };
const key = (owner: Address) => "copy-owner-receipts:v1:" + owner.toLowerCase();
const publicEntry = ({ action, hash, state }: Entry): OwnerReceipt => ({ action, hash, state });

export function createOwnerReceipts(store: AtomicStore) {
  async function read(owner: Address): Promise<Record> {
    const { value } = await store.read(key(owner));
    return value ? JSON.parse(value) as Record : initial;
  }

  async function reconcile(owner: Address, entry: Entry, rpc: Rpc, checkChain?: Promise<number>,
    finalizedHead?: FinalizedHead) {
    const state = await ownerReceiptState(rpc, entry, checkChain, finalizedHead);
    if (state === entry.state) return publicEntry(entry);
    return updateRecord<OwnerReceipt>(store, key(owner), value => {
      const record = value as Record;
      const current = record.entries.find(item => item.hash === entry.hash);
      if (!current || current.state !== "pending") return { result: publicEntry(current ?? entry) };
      const next = { ...current, state };
      return { result: publicEntry(next), value: { ...record, entries: record.entries.map(item => item === current ? next : item) } };
    });
  }

  return {
    async list(owner: Address) { return (await read(owner)).entries.map(publicEntry); },
    // True when a finalized grant batch prepared here, with its execution fee, set exactly these onchain terms.
    async paidGrant(owner: Address, grant: { expiry: bigint; perOrder: bigint; total: bigint }) {
      return (await read(owner)).entries.some(({ state, request }) => state === "confirmed" && request.action === "grant" &&
        request.grant?.feeRaw !== undefined && BigInt(request.grant.feeRaw) > BigInt(0) &&
        BigInt(request.grant.expiry) === grant.expiry && BigInt(request.grant.perOrderRaw) === grant.perOrder &&
        BigInt(request.grant.totalRaw) === grant.total);
    },
    remember(owner: Address, request: UnsignedAccountRequest) {
      if (!isAddressEqual(owner, request.from)) throw new Error("Owner request mismatch.");
      return updateRecord(store, key(owner), value => {
        const record = value as Record | null ?? initial;
        if (["fund", "withdraw", "withdraw-nvdac"].includes(request.action) &&
            record.entries.some(entry => entry.action === request.action && entry.state === "pending")) {
          throw new TradingAccountError(409, finalityLevel() === "latest" ? "A transaction for this action is awaiting confirmation." :
            "A transaction for this action is awaiting Base finality.");
        }
        return { result: request, value: { ...record, prepared: [request, ...record.prepared.filter(item => ownerRequestId(item) !== ownerRequestId(request))].slice(0, 16) } };
      });
    },
    async track(owner: Address, input: unknown, rpc: Rpc) {
      const data = input as { action?: unknown; hash?: unknown; requestId?: unknown } | null;
      if (typeof data?.hash !== "string" || !isHash(data.hash) || typeof data.action !== "string" || typeof data.requestId !== "string" || !isHash(data.requestId) ||
          !["setup", "fund", "withdraw", "withdraw-nvdac", "revoke", "grant", "revoke-grant"].includes(data.action)) {
        throw new TradingAccountError(400, "Choose a prepared action and a Base transaction hash.");
      }
      const hash = data.hash.toLowerCase() as Hash, action = data.action as AccountAction;
      const entry = await updateRecord<Entry>(store, key(owner), value => {
        const record = value as Record | null ?? initial;
        const previous = record.entries.find(item => item.hash === hash);
        if (previous) return { result: previous };
        const request = record.prepared.find(item => item.action === action && ownerRequestId(item) === data.requestId);
        if (!request) throw new TradingAccountError(409, "Prepare this wallet action before tracking its receipt.");
        const pending: Entry = { hash, action, state: "pending", request };
        return { result: pending, value: { ...record, entries: [pending, ...record.entries].slice(0, 12) } };
      });
      return entry.state === "pending" ? reconcile(owner, entry, rpc) : publicEntry(entry);
    },
    async refresh(owner: Address, rpc: Rpc) {
      const pending = (await read(owner)).entries.filter(item => item.state === "pending");
      if (!pending.length) return false;
      const chain = rpc.getChainId();
      let finalized: ReturnType<Rpc["getBlock"]> | undefined;
      const checks = await Promise.allSettled(pending.map(entry => reconcile(owner, entry, rpc, chain,
        () => finalized ??= rpc.getBlock({ blockTag: settledTag() }))));
      return checks.some(result => result.status === "rejected");
    },
  };
}

async function ownerReceiptState(rpc: Rpc, { hash, request }: Entry, chain = rpc.getChainId(),
  finalizedHead: FinalizedHead = () => rpc.getBlock({ blockTag: settledTag() })): Promise<OwnerReceipt["state"]> {
  if (await chain !== accountChainId) throw new Error("Wrong chain.");
  const tx = await rpc.getTransaction({ hash }).catch(error => { if (error instanceof TransactionNotFoundError) return null; throw error; });
  if (!tx) return "pending";
  if (tx.hash !== hash || !tx.to || !isAddressEqual(tx.to, request.to) || !isAddressEqual(tx.from, request.from) ||
      tx.value !== BigInt(0) || tx.input !== request.data) return "failed";
  if (tx.blockNumber === null || !tx.blockHash) return "pending";
  const [receipt, finalized] = await Promise.all([
    rpc.getTransactionReceipt({ hash }).catch(error => { if (error instanceof TransactionReceiptNotFoundError) return null; throw error; }),
    finalizedHead(),
  ]);
  if (!receipt || finalized.number === null || receipt.blockNumber > finalized.number) return "pending";
  const canonical = await rpc.getBlock({ blockNumber: receipt.blockNumber });
  if (!canonical.hash || canonical.hash !== receipt.blockHash || receipt.blockHash !== tx.blockHash ||
      receipt.transactionHash !== hash || receipt.blockNumber !== tx.blockNumber) return "pending";
  if (receipt.status !== "success") return "failed";
  const logs = receipt.logs.filter(log => !log.removed && log.transactionHash === hash && log.blockHash === receipt.blockHash);
  if (request.action === "grant" || request.action === "revoke-grant") {
    const expected = request.grant;
    const count = logs.filter(log => {
      if (!isAddressEqual(log.address, deployedCopyPolicy.address)) return false;
      try {
        const event = decodeEventLog({ abi: grantAbi, data: log.data, topics: log.topics });
        if (!isAddressEqual(event.args.wallet, request.account)) return false;
        return expected ? event.eventName === "Authorized" && isAddressEqual(event.args.executor, deployedCopyPolicy.executor) &&
          event.args.expiry === BigInt(expected.expiry) && event.args.perOrderUSDC === BigInt(expected.perOrderRaw) &&
          event.args.totalUSDC === BigInt(expected.totalRaw) : event.eventName === "Revoked";
      } catch { return false; }
    }).length;
    if (count !== 1) return "failed";
    if (expected?.feeRaw !== undefined && BigInt(expected.feeRaw) > BigInt(0)) {
      const fees = logs.filter(log => {
        if (!isAddressEqual(log.address, settlement.address)) return false;
        try {
          const { args } = decodeEventLog({ abi: [fundingAbi[1]], data: log.data, topics: log.topics });
          return isAddressEqual(args.from, request.account) && isAddressEqual(args.to, copyExecutionFee.recipient) &&
            String(args.value) === expected.feeRaw;
        } catch { return false; }
      }).length;
      if (fees !== 1) return "failed";
    }
    return expected ? "confirmed" : "revoked";
  }
  if (request.action === "fund" || request.action === "withdraw" || request.action === "withdraw-nvdac") {
    const token = request.action === "withdraw-nvdac" ? deployedCopyPolicy.token.address : settlement.address;
    const funding = request.action === "fund";
    const count = logs.filter(log => {
      if (!isAddressEqual(log.address, token)) return false;
      try {
        const { args } = decodeEventLog({ abi: [fundingAbi[1]], data: log.data, topics: log.topics });
        return isAddressEqual(args.from, funding ? request.from : request.account) &&
          isAddressEqual(args.to, funding ? request.account : request.from) && String(args.value) === request.amountRaw;
      } catch { return false; }
    }).length;
    if (count !== 1) return "failed";
  }
  return "confirmed";
}
