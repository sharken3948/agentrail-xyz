import "server-only";

import { decodeEventLog, TransactionNotFoundError, TransactionReceiptNotFoundError, type Address, type Hash, type Hex } from "viem";
import { transferEvent } from "@/lib/b20/evidence";
import { findB20Asset } from "@/lib/b20/assets";
import { settlement } from "@/lib/b20/venues";
import type { createBaseRpc } from "@/lib/base/rpc";
import { settledTag } from "./finality";

type Rpc = ReturnType<typeof createBaseRpc>;
// Internal evidence for a known submission. No public endpoint accepts submissions or hashes.
export type SubmittedCopy = {
  hash: Hash; sender: Address; target: Address; calldata: Hex; account: Address; pool: Address;
  token: Address; side: "BUY" | "SELL"; maximumIn: bigint; minimumOut: bigint;
};
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const zero = BigInt(0);

export async function reconcileCopyReceipt(rpc: Rpc, order: SubmittedCopy) {
  if (await rpc.getChainId() !== 8453 || !findB20Asset(order.token) || order.minimumOut <= zero || order.maximumIn <= zero) {
    return { status: "unverified" } as const;
  }
  const [tx, receipt, finalized] = await Promise.all([
    rpc.getTransaction({ hash: order.hash }).catch(error => { if (error instanceof TransactionNotFoundError) return null; throw error; }),
    rpc.getTransactionReceipt({ hash: order.hash }).catch(error => { if (error instanceof TransactionReceiptNotFoundError) return null; throw error; }),
    rpc.getBlock({ blockTag: settledTag() }),
  ]);
  if (receipt === null || finalized.number === null || receipt.blockNumber > finalized.number) return { status: "pending" } as const;
  if (!tx?.to || !same(tx.to, order.target) || !same(tx.from, order.sender) || !same(tx.input, order.calldata) ||
      tx.value !== zero || tx.hash !== order.hash || receipt.transactionHash !== order.hash ||
      tx.blockHash !== receipt.blockHash || tx.blockNumber !== receipt.blockNumber ||
      !same(receipt.from, tx.from) || !receipt.to || !same(receipt.to, tx.to)) return { status: "unverified" } as const;
  const canonical = await rpc.getBlock({ blockNumber: receipt.blockNumber });
  if (canonical.hash !== receipt.blockHash) return { status: "unverified" } as const;
  if (receipt.status !== "success") return { status: "failed" } as const;

  const input = order.side === "BUY" ? settlement.address : order.token;
  const output = order.side === "BUY" ? order.token : settlement.address;
  let spent = zero, received = zero;
  const seen = new Set<number>();
  for (const log of receipt.logs) {
    let args;
    try { args = decodeEventLog({ abi: [transferEvent], data: log.data, topics: log.topics }).args; }
    catch { continue; }
    const fromAccount = same(args.from, order.account), toAccount = same(args.to, order.account);
    if (!fromAccount && !toAccount) continue;
    if (log.removed || log.transactionHash !== order.hash || log.blockHash !== receipt.blockHash ||
        log.logIndex === null || seen.has(log.logIndex)) return { status: "unverified" } as const;
    seen.add(log.logIndex);
    if (fromAccount && same(args.to, order.pool) && same(log.address, input)) spent += args.value;
    else if (toAccount && same(args.from, order.pool) && same(log.address, output)) received += args.value;
    else return { status: "unverified" } as const;
  }
  if (spent <= zero || spent > order.maximumIn || received < order.minimumOut ||
      (order.side === "BUY" ? spent !== order.maximumIn : received !== order.minimumOut)) {
    return { status: "unverified" } as const;
  }
  return { status: "confirmed", hash: order.hash, blockHash: receipt.blockHash, blockNumber: String(receipt.blockNumber),
    inputRaw: String(spent), outputRaw: String(received) } as const;
}
