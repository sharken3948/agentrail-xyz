import type { Address, Hash } from "viem";

export type Range = { from: number; to: number };
export type Source = "registration" | "wallet";
export type IdentityEvent = { id: string; source: Source; hash: Hash; block: number };
export type TransferObservation = { from: Address; to: Address; asset: string; hash: Hash; block: number; index: number };

export type RangeData = Range & {
  registrations?: IdentityEvent[];
  wallets?: IdentityEvent[];
  transfers?: TransferObservation[];
};
export type DiscoveryRow = {
  id: string;
  event: IdentityEvent;
  wallet: Address | null;
  resolution: "registered" | "unset" | "missing" | "unavailable";
  activity: { asset: string; hash: Hash; block: number; status: "buy" | "sell" | "transfer" | "unclassified" }[];
};

export type Snapshot = {
  chainId: 8453;
  from: number;
  to: number;
  blockHash: Hash;
  observedAt: string;
  registrationBlocks: number;
  walletEventBlocks: number;
  transferBlocks: number;
  gaps: { from: number; to: number; missing: ("registrations" | "wallets" | "transfers")[] }[];
  transferLogs: number;
  allDiscovered: number;
  rows: DiscoveryRow[];
};

export const maxBlocks = 15_000;
export const windowSize = 500;
export const maxIdentities = 1_000;

export function planRanges(from: number, to: number, size = windowSize): Range[] {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from ||
    to - from >= maxBlocks || !Number.isInteger(size) || size < 1 || size > windowSize) {
    throw new Error("Invalid discovery block range or window size.");
  }
  const ranges: Range[] = [];
  for (let start = from; start <= to; start += size) ranges.push({ from: start, to: Math.min(to, start + size - 1) });
  return ranges;
}

export function collectIdentities(windows: RangeData[]) {
  const ids = new Map<string, IdentityEvent>();
  for (const event of windows.flatMap(window => [...window.registrations ?? [], ...window.wallets ?? []])) {
    const prior = ids.get(event.id);
    if (!prior || (event.source === "registration" && prior.source !== "registration") ||
      (event.source === prior.source && event.block > prior.block)) ids.set(event.id, event);
  }
  return [...ids.values()].sort((a, b) => b.block - a.block || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
}

export function matchTransfers(windows: RangeData[], wallets: Address[]) {
  const matches = new Map(wallets.map(wallet => [wallet.toLowerCase(), new Map<string, TransferObservation>()]));
  const seen = new Set<string>();
  for (const event of windows.flatMap(window => window.transfers ?? [])) {
    const key = `${event.hash}:${event.index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const address of [event.from, event.to]) matches.get(address.toLowerCase())?.set(key, event);
  }
  return { matches, transferLogs: seen.size };
}

export function summarizeCoverage(windows: RangeData[]) {
  const fields = ["registrations", "wallets", "transfers"] as const;
  const counts = fields.map(field => windows.reduce((sum, window) => sum + (window[field] === undefined ? 0 : window.to - window.from + 1), 0));
  return {
    registrationBlocks: counts[0],
    walletEventBlocks: counts[1],
    transferBlocks: counts[2],
    gaps: windows.flatMap(window => {
      const missing = fields.filter(field => window[field] === undefined);
      return missing.length ? [{ from: window.from, to: window.to, missing }] : [];
    }),
  };
}

export function activityLabel(count: number, coveredBlocks: number) {
  if (!coveredBlocks) return "Activity scan unavailable";
  return count ? `${count} observed ${count === 1 ? "transaction" : "transactions"}` : "None observed in scanned blocks";
}

export function discoveryStats(rows: DiscoveryRow[]) {
  const addresses = new Set<string>();
  const active = new Set<string>();
  const statusByTransaction = new Map<string, DiscoveryRow["activity"][number]["status"]>();
  for (const row of rows) {
    if (!row.wallet || row.resolution !== "registered") continue;
    const wallet = row.wallet.toLowerCase();
    addresses.add(wallet);
    if (row.activity.length) active.add(wallet);
    for (const transaction of row.activity) {
      const key = `${wallet}:${transaction.hash}`;
      const prior = statusByTransaction.get(key);
      statusByTransaction.set(key, prior === undefined || prior === transaction.status ? transaction.status : "unclassified");
    }
  }
  const statuses = [...statusByTransaction.values()];
  return {
    wallets: addresses.size,
    active: active.size,
    transactions: statuses.length,
    verified: statuses.filter(kind => kind === "buy" || kind === "sell").length,
    unclassified: statuses.filter(kind => kind === "unclassified").length,
  };
}

const rowsPerPage = 20;

export function pageDiscovery(rows: DiscoveryRow[], rawPage: unknown, activityOnly: boolean) {
  const filtered = activityOnly ? rows.filter(row => row.activity.length > 0) : rows;
  const lastPage = Math.max(1, Math.ceil(filtered.length / rowsPerPage));
  const requested = typeof rawPage === "string" && /^[1-9][0-9]{0,6}$/.test(rawPage) && rawPage === rawPage.trim() ? Number(rawPage) : 1;
  const currentPage = Math.min(requested, lastPage);
  return { currentPage, lastPage, rows: filtered.slice((currentPage - 1) * rowsPerPage, currentPage * rowsPerPage) };
}
