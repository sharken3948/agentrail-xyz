import "server-only";

import { decodeEventLog, isAddressEqual, parseAbi, size, type Address, type Hex } from "viem";
import { hashPattern, usdc, type Confirmation } from "./protocol";

const events = parseAbi([
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

type Receipt = { status: string; transactionHash: Hex; blockHash: Hex; blockNumber: bigint;
  logs: readonly { address: Address; topics: [] | [Hex, ...Hex[]]; data: Hex; logIndex: number;
    blockNumber: bigint; transactionHash: Hex; blockHash: Hex; removed: boolean }[] };
type Reader = {
  getChainId(): Promise<number>;
  getTransactionReceipt(input: { hash: Hex }): Promise<Receipt | null>;
  getBlock(input: { blockTag: "finalized" } | { blockNumber: bigint }): Promise<{ number: bigint | null; hash: Hex | null; timestamp: bigint }>;
};

type Evidence = { status: "pending" | "failed" } | { status: "confirmed"; blockHash: Hex };
export type RefundTransfer = { transaction: Hex; from: Address; to: Address; amount: string };

async function finalizedReceipt(rpc: Reader, transaction: Hex) {
  if (await rpc.getChainId() !== 8453) return null;
  const [receipt, finalized] = await Promise.all([
    rpc.getTransactionReceipt({ hash: transaction }), rpc.getBlock({ blockTag: "finalized" }),
  ]);
  if (!receipt || receipt.transactionHash.toLowerCase() !== transaction || finalized.number === null || !finalized.hash ||
      !hashPattern.test(finalized.hash) || !hashPattern.test(receipt.blockHash) ||
      receipt.blockNumber < BigInt(0) || receipt.blockNumber > finalized.number ||
      receipt.blockNumber === finalized.number && finalized.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) return null;
  const canonical = await rpc.getBlock({ blockNumber: receipt.blockNumber });
  return canonical.hash && canonical.number === receipt.blockNumber &&
    canonical.hash.toLowerCase() === receipt.blockHash.toLowerCase() ? { receipt, canonical } : null;
}

function canonicalLogs(receipt: Receipt, transaction: Hex) {
  const logs = receipt.logs.filter(log => isAddressEqual(log.address, usdc));
  const indices = new Set<number>();
  for (const log of logs) {
    if (log.removed || log.blockNumber !== receipt.blockNumber || log.blockHash.toLowerCase() !== receipt.blockHash.toLowerCase() ||
        log.transactionHash.toLowerCase() !== transaction || !Number.isSafeInteger(log.logIndex) || log.logIndex < 0 ||
        indices.has(log.logIndex)) return null;
    indices.add(log.logIndex);
  }
  return logs;
}

export function createReceiptEvidenceReader(client: () => Reader) {
  return async ({ transaction, payer, nonce, validAfter, validBefore, requirements: expected }: Confirmation): Promise<Evidence> => {
    try {
      const anchored = await finalizedReceipt(client(), transaction);
      if (!anchored) return { status: "pending" };
      const { receipt, canonical } = anchored;
      if (receipt.status !== "success" || typeof canonical.timestamp !== "bigint" ||
          canonical.timestamp <= BigInt(validAfter) || canonical.timestamp >= BigInt(validBefore)) return { status: "failed" };
      const logs = canonicalLogs(receipt, transaction);
      if (!logs) return { status: "failed" };
      for (let i = 0; i + 1 < logs.length; i++) {
        try {
          const used = logs[i];
          const next = logs[i + 1];
          if (used.topics.length !== 3 || used.data !== "0x" || next.topics.length !== 3 || size(next.data) !== 32 ||
              next.logIndex !== used.logIndex + 1) continue;
          const auth = decodeEventLog({ abi: events, ...used });
          if (auth.eventName !== "AuthorizationUsed" || !isAddressEqual(auth.args.authorizer, payer) ||
              auth.args.nonce.toLowerCase() !== nonce) continue;
          const transfer = decodeEventLog({ abi: events, ...next });
          if (transfer.eventName === "Transfer" &&
              isAddressEqual(transfer.args.from, payer) && isAddressEqual(transfer.args.to, expected.payTo) &&
              transfer.args.value === BigInt(expected.amount)) return { status: "confirmed", blockHash: receipt.blockHash };
        } catch { /* Other USDC events carry no payment evidence. */ }
      }
      return { status: "failed" };
    } catch { return { status: "pending" }; }
  };
}

export function createReceiptConfirmer(client: () => Reader) {
  const reader = createReceiptEvidenceReader(client);
  return async (payment: Confirmation) => (await reader(payment)).status;
}

export function createRefundEvidenceReader(client: () => Reader) {
  return async ({ transaction, from, to, amount }: RefundTransfer): Promise<Evidence> => {
    try {
      const anchored = await finalizedReceipt(client(), transaction);
      if (!anchored) return { status: "pending" };
      const { receipt } = anchored;
      const logs = canonicalLogs(receipt, transaction);
      if (receipt.status !== "success" || !logs) return { status: "failed" };
      let matched = 0;
      for (const log of logs) {
        try {
          const event = decodeEventLog({ abi: events, ...log });
          if (event.eventName === "Transfer" && isAddressEqual(event.args.from, from) &&
              isAddressEqual(event.args.to, to) && event.args.value === BigInt(amount)) matched++;
        } catch { /* Other USDC events carry no refund evidence. */ }
      }
      return matched === 1 ? { status: "confirmed", blockHash: receipt.blockHash } : { status: "failed" };
    } catch { return { status: "pending" }; }
  };
}
