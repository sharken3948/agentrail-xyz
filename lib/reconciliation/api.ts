import { formatUnits } from "viem";
import { b20Assets } from "../b20/assets";
import { isRateLimit, maxRange, pageSize, planWindow, scanB20, scanWindow, type B20Client } from "../b20/evidence";
import { settlement } from "../b20/venues";
import { parseBaseAddress } from "../wallets/model";
import { createAdmission } from "../storage/admission";
import { createMemoryStore, type AtomicStore } from "../storage/atomic";
import { observe } from "../storage/metrics";
import { pilotLimits, reconciliationPath } from "./contract";
import { disabledPaymentResponse } from "../payments/protocol";
import type { PaymentGate } from "../payments/gate";

const chainId = 8453;
const explorer = "https://basescan.org";
const queryKeys = new Set(["wallet", "from", "to", "asset", "end", "offset", "windowFingerprint"]);
const blockPattern = /^(?:0|[1-9][0-9]{0,13})$/;

type ApiClient = B20Client & { getChainId(): Promise<number> };
type Scan = Extract<Awaited<ReturnType<typeof scanB20>>, { status: "ok" }>;
type ErrorCode = "INVALID_QUERY" | "INVALID_CURSOR" | "BLOCK_NOT_FINALIZED" | "METHOD_NOT_ALLOWED" |
  "WINDOW_CHANGED" | "RATE_LIMITED" | "WINDOW_TOO_DENSE" | "UPSTREAM_LIMITED" | "UPSTREAM_UNAVAILABLE" | "REQUEST_TIMEOUT" | "PILOT_UNAVAILABLE";

function json(body: object, status: number, headers?: Record<string, string>) {
  return Response.json(body, { status, headers: {
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    ...headers,
  } });
}

function error(status: number, code: ErrorCode, message: string, headers?: Record<string, string>) {
  return json({ version: "v1", error: { code, message } }, status, headers);
}

function parseQuery(url: URL) {
  if (url.search.length > 512) return null;
  const query = url.searchParams;
  const seen = new Set<string>();
  for (const key of query.keys()) {
    if (!queryKeys.has(key) || seen.has(key)) return null;
    seen.add(key);
  }
  const wallet = parseBaseAddress(query.get("wallet"));
  const from = query.get("from") ?? "";
  const to = query.get("to") ?? "";
  if (!wallet || !blockPattern.test(from) || !blockPattern.test(to)) return null;

  const assetFilter = query.get("asset");
  const asset = assetFilter === null ? undefined : b20Assets.find(item =>
    item.symbol.toLowerCase() === assetFilter.toLowerCase() || item.address.toLowerCase() === assetFilter.toLowerCase());
  if (assetFilter !== null && !asset) return null;

  const end = query.get("end");
  const offset = query.get("offset");
  const windowFingerprint = query.get("windowFingerprint");
  if ((end === null) !== (offset === null) || (end !== null && !blockPattern.test(end)) ||
      (offset !== null && (!blockPattern.test(offset) || Number(offset) >= pilotLimits.maxLogsPerWindow)) ||
      (windowFingerprint !== null && (offset === null || offset === "0" || !/^[a-f0-9]{64}$/.test(windowFingerprint)))) return null;
  const params = { from, to, end: end ?? undefined, offset: offset ?? undefined };
  if (!planWindow(BigInt(to), params)) return null;
  return { wallet, asset, params, windowFingerprint };
}

function serializeRow(row: Scan["rows"][number]) {
  const proof = row.classification;
  const verified = proof.kind === "buy" || proof.kind === "sell" ? proof : null;
  const attribution = verified?.route?.attribution;
  return {
    classification: verified?.kind === "buy" ? "BUY" : verified ? "SELL" :
      proof.kind === "transfer" ? "TRANSFER_ONLY" : "UNCLASSIFIED",
    reason: proof.reason,
    transactionHash: row.hash,
    blockNumber: String(row.block),
    blockHash: row.blockHash,
    blockTimestamp: row.timestamp?.toString() ?? null,
    asset: { ...row.asset, rawQuantity: String(row.raw), blockEndScaling: row.scaled },
    settlement: verified ? { ...settlement, rawQuantity: String(verified.settlementRaw),
      quantity: formatUnits(verified.settlementRaw, settlement.decimals) } : null,
    evidence: {
      transactionUrl: `${explorer}/tx/${row.hash}#eventlog`,
      blockUrl: `${explorer}/block/${row.block}`,
      transferLogIndex: row.logIndex,
      from: row.from,
      to: row.to,
      receiptConfirmed: row.confirmed,
      receiptStatus: row.receiptStatus,
      trade: verified ? {
        method: verified.method, factory: verified.factory, pool: verified.pool, router: verified.router,
        tickSpacing: verified.spacing, swapLogIndex: verified.swapIndex, settlementLogIndex: verified.settlementIndex,
        signedPoolDeltas: { stock: String(verified.poolDeltas.stock), usdc: String(verified.poolDeltas.usdc) },
        route: verified.route ? {
          target: verified.route.target,
          attribution: attribution?.kind === "user-operation" ? { ...attribution, gasCost: String(attribution.gasCost) } : attribution,
        } : null,
      } : null,
      gaps: row.evidenceGaps,
    },
  } as const;
}

function resultBody(scan: Scan, query: NonNullable<ReturnType<typeof parseQuery>>) {
  const rows = scan.rows.map(serializeRow);
  const verifiedTrades = rows.filter(row => row.classification === "BUY" || row.classification === "SELL");
  const transferOnly = rows.filter(row => row.classification === "TRANSFER_ONLY");
  const unclassified = rows.filter(row => row.classification === "UNCLASSIFIED");
  const rowsWithEvidenceGaps = rows.filter(row => row.evidence.gaps.length).length;
  const warnings = [
    { code: "LIMITED_ROUTE_COVERAGE", message: "Verification covers isolated supported Slipstream B20/USDC fills only. Split routes, alternate settlement and unsupported attribution can remain unclassified." },
    { code: "PROVIDER_LOG_COMPLETENESS_UNVERIFIED", message: "Coverage is limited to provider-returned wallet Transfer logs for the selected assets. Independent log completeness is unknown." },
  ];
  if (scan.next) warnings.push({ code: "MORE_PAGES", message: "Follow pagination.next to continue through the current window or older blocks." });
  if (scan.discardedLogs || rowsWithEvidenceGaps) {
    warnings.push({ code: "INCOMPLETE_DATA", message: "Some returned logs were discarded or some evidence was unavailable. See coverage counts and row evidence gaps." });
  }
  return {
    version: "v1",
    network: { name: "Base Mainnet", chainId, finality: "finalized", finalizedBlock: String(scan.head) },
    query: { wallet: query.wallet, from: query.params.from, to: query.params.to, asset: query.asset ?? null },
    verifiedTrades, transferOnly, unclassified,
    coverage: {
      basis: "wallet-transfer-logs",
      assets: query.asset ? [query.asset] : b20Assets,
      window: { from: String(scan.window.start), to: String(scan.window.end) },
      providerLogCompleteness: "unknown",
      windowMatchingLogs: scan.count,
      discardedLogs: scan.discardedLogs,
      pageRows: rows.length,
      rowsWithEvidenceGaps,
      pageEvidenceComplete: scan.discardedLogs === 0 && rowsWithEvidenceGaps === 0,
    },
    pagination: { pageSize, offset: scan.window.offset,
      next: scan.next ? { end: String(scan.next.end), offset: scan.next.offset,
        ...(scan.next.offset > 0 ? { windowFingerprint: scan.windowFingerprint } : {}),
      } : null },
    warnings,
  };
}

export function methodNotAllowed() {
  return error(405, "METHOD_NOT_ALLOWED", "Use GET for reconciliation.", { Allow: "GET, OPTIONS" });
}

export function createReconciliationHandler(createClient: (signal: AbortSignal) => ApiClient, {
  now = () => performance.now(), requestTimeoutMs = pilotLimits.requestTimeoutMs, backend = createMemoryStore(now), payment,
}: { now?: () => number; requestTimeoutMs?: number; backend?: AtomicStore; payment?: PaymentGate } = {}) {
  const admit = createAdmission(backend, "b20-reconcile", { requestsPerMinute: pilotLimits.requestsPerMinute,
    concurrency: pilotLimits.concurrentRequests, leaseMs: 25_000 });
  return observe("b20.reconcile", async (record, request: Request) => {
    const validated = parseQuery(new URL(request.url));
    if (!validated) return error(400, "INVALID_QUERY",
      `Supply a nonzero Base wallet, an inclusive range of 1–${maxRange} blocks, a supported asset if filtering, and paired pagination values if continuing.`);

    const query = validated;
    async function prepare() {
      let slot;
      try { slot = await admit(); }
      catch {
        record("storage-unavailable");
        return error(503, "PILOT_UNAVAILABLE", "Reconciliation admission is temporarily unavailable.", { "Retry-After": "5" });
      }
      if (!slot.release) {
        return error(429, "RATE_LIMITED", "The reconciliation pilot is at capacity. Retry after the indicated delay.",
          { "Retry-After": String(slot.retry) });
      }

      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), requestTimeoutMs);
      const signal = AbortSignal.any([request.signal, deadline.signal]);
      const upstreamLimited = () => error(503, "UPSTREAM_LIMITED", "The Base RPC limited the scan. Coverage is unknown. Retry later or narrow the query.", { "Retry-After": "5" });
      const unavailable = () => error(503, "UPSTREAM_UNAVAILABLE", "The Base RPC did not complete the scan. Coverage is unknown.", { "Retry-After": "5" });
      const timedOut = () => error(504, "REQUEST_TIMEOUT", "The scan deadline elapsed. Coverage is unknown. Retry or narrow the query.");
      try {
        signal.throwIfAborted();
        const client = createClient(signal);
        const upstreamChainId = await client.getChainId();
        signal.throwIfAborted();
        if (upstreamChainId !== chainId) return unavailable();
        const scan = await scanB20(client, query.wallet, query.params, {
          asset: query.asset?.address, maxLogs: pilotLimits.maxLogsPerWindow, signal,
          windowFingerprint: query.windowFingerprint ?? true,
        });
        signal.throwIfAborted();
        switch (scan.status) {
          case "ok": return json(resultBody(scan, query), 200);
          case "invalid": return scan.reason === "offset"
            ? error(400, "INVALID_CURSOR", "The pagination offset is outside the scanned window.")
            : error(422, "BLOCK_NOT_FINALIZED", "The requested upper bound is above the finalized Base head.");
          case "too-dense": return error(422, "WINDOW_TOO_DENSE",
            `This window exceeded ${pilotLimits.maxLogsPerWindow} returned logs. Narrow the range or filter by asset.`);
          case "window-changed": return error(409, "WINDOW_CHANGED",
            "The provider returned a different log set for this window. Restart pagination to avoid skipping or repeating observations.");
          case "limited": return upstreamLimited();
          case "unavailable": return unavailable();
        }
      } catch (cause) {
        if (signal.aborted) return timedOut();
        return isRateLimit(cause) ? upstreamLimited() : unavailable();
      } finally {
        clearTimeout(timer);
        deadline.abort();
        await slot.release().catch(() => record("storage-release-failed"));
      }
    }
    if (!payment) {
      const disabled = disabledPaymentResponse(request);
      if (!disabled) return prepare();
      disabled.headers.set("Access-Control-Allow-Origin", "*");
      return disabled;
    }
    const search = new URL(request.url).searchParams;
    search.sort();
    return payment(request, { product: "reconciliation", path: reconciliationPath,
      query: search.toString(), input: query, prepare });
  });
}

export type ReconciliationResult = ReturnType<typeof resultBody>;
