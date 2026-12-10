import { getAddress, isAddress, zeroAddress, type Address, type Hash, type Hex } from "viem";
import type { TransferObservation } from "../discovery/model";

export type Period = { from: number; to: number; hash: Hash; returnedBlocks: number; expectedBlocks: number };
export type Kind = "ordinary" | "delegated" | "smart-account" | "router" | "pool" | "known-contract" | "contract" | "no-code" | "unreviewed";
export type Role = { kind: Kind; basis: string; href?: string; block?: number };
export type Participant = {
  address: Address;
  transactions: number;
  periods: number;
  assets: string[];
  examples: { hash: Hash; block: number }[];
};
export type WalletRow = Participant & { role: Role };
export type WalletSnapshot = {
  periods: Period[];
  participants: number;
  repeatParticipants: number;
  transactionHashes: number;
  rows: WalletRow[];
  observedAt: string;
};

export function parseBaseAddress(value: unknown): Address | null {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value) && value.length === 42 &&
    isAddress(value) && value.toLowerCase() !== zeroAddress ? getAddress(value) : null;
}

export function baseAddressError(value: string) {
  const address = value.trim();
  if (parseBaseAddress(address)) return null;
  if (!address) return "Enter a Base wallet address.";
  if (!address.startsWith("0x")) return "Start the address with 0x.";
  if (!/^0x[0-9a-fA-F]*$/.test(address)) return "Use only the characters 0–9 and A–F after 0x.";
  if (address.length < 42) return "This address is incomplete. Enter all 40 characters after 0x.";
  if (address.length > 42) return "This address is too long. Enter exactly 40 characters after 0x.";
  if (address === zeroAddress) return "Enter a wallet address other than the zero address.";
  return "The address checksum is invalid. Copy the address again to preserve its capitalization.";
}

export function aggregateParticipants(periods: TransferObservation[][]) {
  const participants = new Map<string, { address: Address; hashes: Map<Hash, number>; periods: Set<number>; assets: Set<string>; recent: Map<number, {hash: Hash; block: number}> }>();
  const transactions = new Set<Hash>();
  periods.forEach((transfers, index) => {
    for (const item of transfers) {
      transactions.add(item.hash);
      for (const address of [item.from, item.to]) {
        const key = address.toLowerCase();
        if (key === zeroAddress) continue;
        let row = participants.get(key);
        if (!row) {
          row = { address, hashes: new Map(), periods: new Set(), assets: new Set(), recent: new Map() };
          participants.set(key, row);
        }
        row.hashes.set(item.hash, item.block);
        row.assets.add(item.asset);
        row.periods.add(index);
        const previous = row.recent.get(index);
        if (!previous || previous.block <= item.block) row.recent.set(index, { hash: item.hash, block: item.block });
      }
    }
  });
  return {
    transactionHashes: transactions.size,
    rows: [...participants.values()].map(row => ({
      address: row.address, transactions: row.hashes.size, periods: row.periods.size,
      assets: [...row.assets].sort(), examples: [...row.recent.values()].sort((a, b) => b.block - a.block),
    })).sort((a, b) => b.transactions - a.transactions || a.address.localeCompare(b.address)),
  };
}

export function isRepeat(row: Pick<Participant, "transactions" | "periods">) {
  return row.transactions >= 3 && row.periods >= 2;
}

export function classifyCode(code: Hex | undefined, isSender: boolean, block: number): Role {
  if (!code || code === "0x") {
    return isSender
      ? { kind: "ordinary", basis: "Observed as transaction sender and no runtime code at the snapshot block.", block }
      : { kind: "no-code", basis: "No runtime code at the snapshot block. Sender status was not established.", block };
  }
  if (/^0xef0100[0-9a-f]{40}$/i.test(code)) {
    return { kind: "delegated", basis: "EIP-7702 delegation designation in snapshot bytecode.", block };
  }
  return { kind: "contract", basis: "Runtime code at the snapshot block. Contract role is unresolved.", block };
}

export function isWalletCandidate(role: Role) {
  return role.kind === "ordinary" || role.kind === "delegated" || role.kind === "smart-account";
}

export const roleLabels: Record<Kind, string> = {
  ordinary: "Ordinary wallet evidence", delegated: "Delegated EOA", "smart-account": "ERC-4337 account",
  router: "Verified router", pool: "Verified liquidity pool", "known-contract": "Known contract",
  contract: "Contract · role unresolved", "no-code": "No code · role unresolved", unreviewed: "Role not reviewed",
};

// Future owner claims are separate records from prior public chain observations.
// No caller can create or verify a claim through the evidence routes.
export type WalletAgentClaim = {
  chainId: 8453;
  wallet: Address;
  registry: Address;
  agentId: string;
  proofReference: string;
  verifiedAtBlock: string;
};

export type WalletAuditRow = {
  wallet: Address;
  hash: Hash;
  block: number;
  query: string;
  transfer: { asset: string; confirmed: boolean; amount: string; index: number;
    classification: "buy" | "sell" | "transfer" | "unclassified"; reason: string }[];
};

export function auditCounts(rows: WalletAuditRow[]) {
  const keys = new Set(rows.map(row => `${row.wallet.toLowerCase()}:${row.hash}`));
  const confirmed = new Set(rows.filter(row => row.transfer.some(log => log.confirmed)).map(row => `${row.wallet.toLowerCase()}:${row.hash}`));
  const verified = new Set(rows.filter(row => row.transfer.some(log => log.confirmed && (log.classification === "buy" || log.classification === "sell"))).map(row => row.hash));
  return { sampled: keys.size, confirmed: confirmed.size, verified: verified.size };
}
