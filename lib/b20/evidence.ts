import { createHash } from "node:crypto";
import {
  decodeEventLog, formatUnits, isHash, parseAbi, parseAbiItem, size,
  type Address, type Hash, type Log, type PublicClient,
} from "viem";
import { classifyTrade, type TradeReaders } from "./classification";
import { factoryAbi, poolIdentityAbi } from "./venues";
import { b20Assets, findB20Asset } from "./assets";

export const scanWindow = 500;
export const maxRange = 5000;
export const defaultRange = 2000;
export const pageSize = 12;
export const maxWindowLogs = 2048;

export const transferEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const transferAbi = [transferEvent] as const;
export const scalingAbi = parseAbi([
  "function multiplier() view returns (uint256)",
  "function decimals() view returns (uint8)",
]);

const addresses = b20Assets.map(asset => asset.address);
// The existing public Base log provider accepts at most ten addresses per query.
const addressBatchSize = 10;
const addressBatches = Array.from({ length: Math.ceil(addresses.length / addressBatchSize) },
  (_, i) => addresses.slice(i * addressBatchSize, (i + 1) * addressBatchSize));
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function decodeTransfer(log: Log, wallet: Address) {
  const asset = findB20Asset(log.address);
  if (!asset || log.removed || log.topics.length !== 3 || size(log.data) !== 32 ||
      !log.blockHash || !isHash(log.blockHash) || log.blockNumber === null ||
      !log.transactionHash || !isHash(log.transactionHash) ||
      log.logIndex === null || !Number.isSafeInteger(log.logIndex) || log.logIndex < 0) return null;
  try {
    const { args: { from, to, value } } = decodeEventLog({ abi: transferAbi, data: log.data, topics: log.topics });
    if (!same(from, wallet) && !same(to, wallet)) return null;
    return { asset, from, to, raw: value, hash: log.transactionHash, block: log.blockNumber,
      blockHash: log.blockHash, logIndex: log.logIndex, data: log.data, topics: log.topics };
  } catch {
    return null;
  }
}

type Transfer = NonNullable<ReturnType<typeof decodeTransfer>>;
const multiplierScale = BigInt("1000000000000000000");

// Base B20 scales raw units with integer division before applying token decimals.
export function scaleTransfer(raw: bigint, multiplier: bigint, decimals: number) {
  if (raw < 0 || multiplier <= 0 || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null;
  return {
    multiplier: formatUnits(multiplier, 18),
    shares: formatUnits(raw * multiplier / multiplierScale, decimals),
  };
}

const uint = (input: unknown) =>
  typeof input === "string" && /^[0-9]{1,14}$/.test(input) && input === input.trim() ? BigInt(input) : null;

export type ScanParams = { from?: unknown; to?: unknown; end?: unknown; offset?: unknown; windowFingerprint?: unknown };
type Window = { from: bigint; to: bigint; start: bigint; end: bigint; offset: number };

export function planWindow(head: bigint, params: ScanParams, windowBlocks = scanWindow): Window | null {
  const defaultFrom = head >= defaultRange ? head - BigInt(defaultRange - 1) : BigInt(0);
  const from = params.from === undefined && params.to === undefined ? defaultFrom : uint(params.from);
  const to = params.from === undefined && params.to === undefined ? head : uint(params.to);
  if (from === null || to === null || to < from || to > head || to - from >= Math.max(maxRange, windowBlocks)) return null;

  const end = params.end === undefined ? to : uint(params.end);
  const offset = params.offset === undefined ? BigInt(0) : uint(params.offset);
  if (params.windowFingerprint !== undefined && (offset === null || offset === BigInt(0) ||
      typeof params.windowFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(params.windowFingerprint))) return null;
  if (end === null || end < from || end > to || (to - end) % BigInt(windowBlocks) !== BigInt(0) ||
      offset === null || offset >= maxWindowLogs || offset % BigInt(pageSize) !== BigInt(0)) return null;

  const windowStart = end - BigInt(windowBlocks - 1);
  return { from, to, start: windowStart > from ? windowStart : from, end, offset: Number(offset) };
}

export type B20Client = Pick<PublicClient, "getLogs" | "readContract"> & {
  getBlock(params: { blockTag: "finalized" | "latest" } | { blockNumber: bigint }): Promise<{
    number: bigint | null;
    hash: Hash | null;
    timestamp?: bigint | null;
  }>;
  getTransaction(params: { hash: Hash }): ReturnType<TradeReaders["transaction"]>;
  getTransactionReceipt(params: { hash: Hash }): Promise<{
    transactionHash: Hash;
    blockHash: Hash;
    blockNumber: bigint;
    status: "success" | "reverted";
    from: Address;
    to: Address | null;
    gasUsed?: bigint;
    effectiveGasPrice?: bigint;
    l1Fee?: bigint | null;
    logs: Log[];
  }>;
};

function memo<K, V>(load: (key: K) => Promise<V>) {
  const cache = new Map<K, Promise<V>>();
  return (key: K) => {
    const existing = cache.get(key);
    if (existing) return existing;
    const pending = load(key);
    cache.set(key, pending);
    return pending;
  };
}

function sameLog(event: Transfer, log: Log) {
  return !log.removed && log.logIndex === event.logIndex && same(log.address, event.asset.address) &&
    same(log.data, event.data) && log.topics.length === event.topics.length &&
    log.topics.every((topic, index) => same(topic, event.topics[index]));
}

export function isRateLimit(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const info = error as Error & { code?: number; status?: number; shortMessage?: string; details?: string };
  return info.status === 429 || info.code === 429 || info.code === -32005 ||
    /too many requests|rate limit|request limit|limit exceeded|log response size/i.test(info.details ?? info.shortMessage ?? info.message) ||
    isRateLimit(info.cause);
}

// headTag bounds the scan. Evidence and proof pages keep the default "finalized". Only the copy monitor in
// beta instant mode (AGENTRAIL_FINALITY_LEVEL=latest) passes "latest".
type ScanOptions = { asset?: Address; maxLogs?: number; signal?: AbortSignal; windowFingerprint?: string | true; windowBlocks?: number;
  headTag?: "finalized" | "latest" };

function matchesReceiptCoordinates(logs: Log[], event: Transfer) {
  let lastIndex = -1;
  return logs.every(log => {
    const { logIndex, blockHash, transactionHash } = log;
    if (log.removed || logIndex === null || !Number.isSafeInteger(logIndex) || logIndex <= lastIndex ||
        log.blockNumber !== event.block || !blockHash || !same(blockHash, event.blockHash) ||
        !transactionHash || !same(transactionHash, event.hash)) return false;
    lastIndex = logIndex;
    return true;
  });
}

export async function scanB20(client: B20Client, wallet: Address, params: ScanParams, options: ScanOptions = {}) {
  try {
    const { number: head } = await client.getBlock({ blockTag: options.headTag ?? "finalized" });
    if (head === null) return { status: "unavailable" } as const;
    const window = planWindow(head, params, options.windowBlocks);
    if (!window) return { status: "invalid", head, reason: "window" } as const;

    const filter = { event: transferEvent, fromBlock: window.start, toBlock: window.end, strict: true } as const;
    const groups = await Promise.all((options.asset ? [options.asset] : addressBatches).flatMap(address => [
      client.getLogs({ ...filter, address, args: { from: wallet } }),
      client.getLogs({ ...filter, address, args: { to: wallet } }),
    ]));

    const unique = new Map<string, Transfer>();
    if (groups.reduce((count, logs) => count + logs.length, 0) > (options.maxLogs ?? maxWindowLogs)) {
      return { status: "too-dense" } as const;
    }
    let discardedLogs = 0;
    const conflicts = new Set<string>();
    for (const log of groups.flat()) {
      const transfer = decodeTransfer(log, wallet);
      if (transfer && transfer.block >= window.start && transfer.block <= window.end &&
          (!options.asset || same(transfer.asset.address, options.asset))) {
        const key = `${transfer.blockHash.toLowerCase()}:${transfer.logIndex}`;
        const existing = unique.get(key);
        if (conflicts.has(key)) {
          discardedLogs++;
        } else if (existing && (!sameLog(existing, log) ||
                   !same(existing.hash, transfer.hash) || existing.block !== transfer.block)) {
          discardedLogs += 2;
          unique.delete(key);
          conflicts.add(key);
        } else {
          unique.set(key, transfer);
        }
      } else {
        discardedLogs++;
      }
    }
    const sorted = [...unique.values()].sort((a, b) => a.block === b.block
      ? b.logIndex - a.logIndex || a.blockHash.toLowerCase().localeCompare(b.blockHash.toLowerCase())
      : a.block > b.block ? -1 : 1);
    const nextOffset = window.offset + pageSize;
    const hasMoreInWindow = nextOffset < sorted.length;
    let windowFingerprint: string | undefined;
    if (options.windowFingerprint && (hasMoreInWindow || typeof options.windowFingerprint === "string")) {
      const hash = createHash("sha256");
      hash.update(JSON.stringify([wallet, options.asset, String(window.from), String(window.to), String(window.end), discardedLogs]));
      for (const event of sorted) {
        hash.update(JSON.stringify([String(event.block), event.blockHash.toLowerCase(), event.hash.toLowerCase(),
          event.logIndex, event.asset.address, event.from, event.to, String(event.raw)]));
      }
      windowFingerprint = hash.digest("hex");
      if (typeof options.windowFingerprint === "string" && windowFingerprint !== options.windowFingerprint) {
        return { status: "window-changed" } as const;
      }
    }
    if (window.offset > 0 && window.offset >= sorted.length) return { status: "invalid", head, reason: "offset" } as const;

    const receipt = memo((hash: Hash) => client.getTransactionReceipt({ hash }).catch(() => null));
    const transaction = memo((hash: Hash) => client.getTransaction({ hash }).catch(() => null));
    const poolIdentity = memo(async (key: `${Address}:${Hash}`) => {
      const [address, blockHash] = key.split(":") as [Address, Hash];
      const at = { address, abi: poolIdentityAbi, blockHash, requireCanonical: true } as const;
      const [factory, spacing] = await Promise.all([
        client.readContract({ ...at, functionName: "factory" }),
        client.readContract({ ...at, functionName: "tickSpacing" }),
      ]);
      return { factory, spacing };
    });
    const block = memo((blockNumber: bigint) => client.getBlock({ blockNumber }).catch(() => null));
    const scaling = memo(async (key: `${Address}:${Hash}`) => {
      const [address, blockHash] = key.split(":") as [Address, Hash];
      const at = { address, blockHash, requireCanonical: true, abi: scalingAbi } as const;
      try {
        const [multiplier, decimals] = await Promise.all([
          client.readContract({ ...at, functionName: "multiplier" }),
          client.readContract({ ...at, functionName: "decimals" }),
        ]);
        return { multiplier, decimals };
      } catch {
        return null;
      }
    });

    async function enrich(event: Transfer) {
      const evidenceGaps: string[] = [];
      const [tx, header] = await Promise.all([receipt(event.hash), block(event.block)]);
      const sameTransaction = tx && same(tx.transactionHash, event.hash) &&
        same(tx.blockHash, event.blockHash) && tx.blockNumber === event.block;
      const canonical = header?.hash && same(header.hash, event.blockHash) && header.number === event.block;
      const receiptStatus = sameTransaction && canonical ? tx.status : null;
      const confirmed = receiptStatus === "success" && tx !== null && matchesReceiptCoordinates(tx.logs, event) &&
        tx.logs.some(log => sameLog(event, log));
      const timestamp = canonical && typeof header.timestamp === "bigint" ? header.timestamp : null;
      if (!canonical) evidenceGaps.push("CANONICAL_BLOCK_UNAVAILABLE");
      if (!confirmed) evidenceGaps.push("RECEIPT_MATCH_UNAVAILABLE");
      if (timestamp === null) evidenceGaps.push("BLOCK_HEADER_UNAVAILABLE");

      async function trackPoolRead<T>(read: Promise<T>) {
        try {
          return await read;
        } catch (error) {
          if (!evidenceGaps.includes("HISTORICAL_POOL_READ_UNAVAILABLE")) evidenceGaps.push("HISTORICAL_POOL_READ_UNAVAILABLE");
          throw error;
        }
      }
      const readers: TradeReaders = {
        async transaction(hash) {
          const result = await transaction(hash);
          if (!result) evidenceGaps.push("TRANSACTION_ENVELOPE_UNAVAILABLE");
          return result;
        },
        poolIdentity: (address, hash) => trackPoolRead(poolIdentity(`${address}:${hash}`)),
        pool: (address, tokenIn, tokenOut, spacing, blockHash) => trackPoolRead(client.readContract({
          address, abi: factoryAbi, functionName: "getPool", args: [tokenIn, tokenOut, spacing],
          blockHash, requireCanonical: true,
        })),
      };
      const scaleKey = `${event.asset.address}:${event.blockHash}` as const;
      const [mult, classification] = await Promise.all([
        confirmed ? scaling(scaleKey) : null,
        classifyTrade(event, wallet, sameTransaction && canonical ? tx : null, confirmed, readers),
      ]);
      const executionFee = confirmed && tx && typeof tx.gasUsed === "bigint" && typeof tx.effectiveGasPrice === "bigint"
        ? tx.gasUsed * tx.effectiveGasPrice : null;
      const l1Fee = confirmed && tx && typeof tx.l1Fee === "bigint" ? tx.l1Fee : null;
      const scaled = mult ? scaleTransfer(event.raw, mult.multiplier, mult.decimals) : null;
      if (!scaled) evidenceGaps.push("BLOCK_END_SCALING_UNAVAILABLE");
      return { ...event, confirmed, receiptStatus, timestamp, classification, executionFee, l1Fee, scaled, evidenceGaps };
    }

    const selected = sorted.slice(window.offset, window.offset + pageSize);
    const rows: Awaited<ReturnType<typeof enrich>>[] = [];
    for (let index = 0; index < selected.length; index += 2) {
      options.signal?.throwIfAborted();
      rows.push(...await Promise.all(selected.slice(index, index + 2).map(enrich)));
    }

    const next = hasMoreInWindow ? { end: window.end, offset: nextOffset } :
      window.start > window.from ? { end: window.start - BigInt(1), offset: 0 } : null;
    return { status: "ok", head, window, next, windowFingerprint, count: sorted.length, discardedLogs, rows } as const;
  } catch (error) {
    return { status: isRateLimit(error) ? "limited" : "unavailable" } as const;
  }
}
