import "server-only";

import type { Address } from "viem";
import { createBaseRpc } from "../base/rpc";
import { defaultRange, scanB20, type B20Client, type ScanParams } from "../b20/evidence";
import { pilotLimits } from "../reconciliation/contract";
import { analyzeWalletPerformance, type PerformanceObservation, type PerformanceScope, type PerformanceWindow } from "./analytics";

const maxPages = 4;
export const maxPerformanceBlocks = defaultRange;
const blockNumber = /^(?:0|[1-9][0-9]{0,13})$/;
type LiveScope = Extract<PerformanceScope, { source: "live" }>;

export function performanceBounds(from: unknown, to: unknown): ScanParams | null {
  if ((from === undefined || from === "") && (to === undefined || to === "")) return {};
  if (typeof from !== "string" || typeof to !== "string" || !blockNumber.test(from) || !blockNumber.test(to)) return null;
  const span = BigInt(to) - BigInt(from);
  return span < BigInt(0) || span >= BigInt(maxPerformanceBlocks) ? null : { from, to };
}

export async function collectWalletPerformance(client: B20Client, wallet: Address, bounds: ScanParams, signal: AbortSignal) {
  const observations: PerformanceObservation[] = [];
  const windows = new Map<bigint, PerformanceWindow>();
  let range: Pick<LiveScope, "from" | "to" | "finalizedHead"> | null = null;
  let stop: LiveScope["stop"] = "page-limit";
  let params = bounds;
  let fingerprint: string | true = true;

  for (let page = 0; page < maxPages; page++) {
    if (signal.aborted) {
      stop = "deadline";
      break;
    }
    const scan = await scanB20(client, wallet, params, {
      signal, maxLogs: pilotLimits.maxLogsPerWindow, windowFingerprint: fingerprint,
    });
    if (signal.aborted) {
      stop = "deadline";
      break;
    }
    if (scan.status !== "ok") {
      if (!range && scan.status === "invalid") return { status: "invalid-range", head: scan.head } as const;
      stop = scan.status === "limited" ? "limited" : scan.status === "too-dense" ? "dense" :
        scan.status === "invalid" || scan.status === "window-changed" ? "window-changed" : "upstream";
      break;
    }

    const { from, to, start, end } = scan.window;
    range ??= { from, to, finalizedHead: scan.head };
    const window = windows.get(end) ?? { from: start, to: end, matchingLogs: scan.count, analyzedLogs: 0, discardedLogs: scan.discardedLogs };
    window.analyzedLogs += scan.rows.length;
    windows.set(end, window);

    for (const row of scan.rows) {
      const proof = row.classification;
      observations.push({
        hash: row.hash, block: row.block, blockHash: row.blockHash, logIndex: row.logIndex, asset: row.asset,
        stockRaw: row.raw, confirmed: row.confirmed, classification: proof.kind, reason: proof.reason,
        settlement: proof.kind === "buy" || proof.kind === "sell"
          ? { raw: proof.settlementRaw, logIndex: proof.settlementIndex, swapLogIndex: proof.swapIndex } : null,
        ...(proof.kind === "buy" || proof.kind === "sell" ? { venue: { pool: proof.pool, factory: proof.factory } } : {}),
        timestamp: row.timestamp, executionFee: row.executionFee, l1Fee: row.l1Fee,
      });
    }
    if (!scan.next) {
      stop = null;
      break;
    }
    params = { from: String(from), to: String(to), end: String(scan.next.end), offset: String(scan.next.offset) };
    fingerprint = scan.next.offset > 0 ? scan.windowFingerprint ?? true : true;
  }

  if (!range) return { status: "unavailable", reason: stop ?? "upstream" } as const;
  return { status: "ready", report: analyzeWalletPerformance(wallet, observations,
    { source: "live", ...range, windows: [...windows.values()], stop }) } as const;
}

export async function lookupWalletPerformance(wallet: Address, bounds: ScanParams) {
  const request = new AbortController();
  const deadline = AbortSignal.timeout(pilotLimits.requestTimeoutMs);
  const signal = AbortSignal.any([request.signal, deadline]);
  try {
    const client = createBaseRpc(signal);
    if (await client.getChainId() !== 8453) return { status: "unavailable", reason: "upstream" } as const;
    return await collectWalletPerformance(client, wallet, bounds, signal);
  } catch {
    return { status: "unavailable", reason: deadline.aborted ? "deadline" : "upstream" } as const;
  } finally {
    request.abort();
  }
}
