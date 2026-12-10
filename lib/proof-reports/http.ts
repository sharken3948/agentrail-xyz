import "server-only";

import { isRecord } from "../identity/profile";
import { parseAgentId } from "../identity/registry";
import { trustedProfileOrigin } from "../identity/wallet-ownership";
import { performanceBounds } from "../performance/server";
import { parseBaseAddress } from "../wallets/model";
import { mediaType, readInputs } from "../http/bounded-request";
import { configuredOrigin, type BetaFeatures } from "../storage/deployment";
import { createAdmission } from "../storage/admission";
import { createMemoryStore, type AtomicStore } from "../storage/atomic";
import { pilot } from "../storage/runtime";
import { observe } from "../storage/metrics";
import { createGenerationRecords, digestKey, generationLeaseMs, idempotencyKeyPattern } from "./generation-records";
import { maxVerificationBytes, proofApiLimits, proofReportApi, proofReportGenerate, proofReportPath, reportHashPattern } from "./contract";
import { verifyProofReport, type ProofReport } from "./report";
import { generateWalletProof, type GenerateReportInput } from "./server";
import { proofReportStore, readPublicProofReport, type ProofReportStore } from "./store";
import { disabledPaymentResponse } from "../payments/protocol";
import type { PaymentGate } from "../payments/gate";
import { auditReportQuery, parseAuditSelection } from "./audit-scope";

const validKeys = new Set(["wallet", "source", "from", "to", "agentId", "includeIdentity", "asset"]);
export const generationErrors = {
  invalid: "Enter a Base wallet, valid source and block range, and an optional decimal ERC-8004 ID.",
  "bounds-required": "Supply both inclusive finalized block bounds for a live report.",
  "audit-missing": "This wallet has no reviewed audit sample.",
  "invalid-range": "The requested blocks are outside the available finalized range.",
  "scan-unavailable": "Base scan failed before it returned usable evidence. Try again or choose an audit sample.",
  busy: "The API request limit was reached. Try again shortly.",
  "generation-pending": "A matching report is being generated. Retry shortly.",
  "idempotency-conflict": "This idempotency key is bound to another report request.",
  "store-full": "The report store has reached capacity.",
  "generation-paused": "Report generation is currently paused.",
  "daily-budget": "Today's report generation budget has been reached.",
  "live-disabled": "Live scans are unavailable. Choose a reviewed audit sample.",
  "identity-disabled": "Identity-bearing report publication is unavailable.",
  unavailable: "The report could not be saved or verified.",
  origin: "Submit the request from the same Agentrail origin.",
} as const;
type GenerationError = keyof typeof generationErrors;

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
function errorResponse(status: number, code: string, message: string, retryAfter?: number) {
  const responseHeaders = new Headers(headers);
  if (retryAfter !== undefined) responseHeaders.set("Retry-After", String(retryAfter));
  return Response.json({ error: { code, message } }, { status, headers: responseHeaders });
}

function failure(status: number, code: GenerationError, form: boolean, retryAfter?: number, query?: Record<string, string>) {
  if (form) return new Response(null, { status: 303, headers: { ...headers,
    Location: `${proofReportPath}?${new URLSearchParams({ ...query, error: code })}` } });
  return errorResponse(status, code, generationErrors[code], retryAfter);
}

function sameOrigin(request: Request, required = false) {
  const origin = request.headers.get("origin");
  if (origin === null) return !required;
  if (configuredOrigin()) return origin === trustedProfileOrigin(request.headers.get("host"));
  return origin === new URL(request.url).origin || origin === trustedProfileOrigin(request.headers.get("host"));
}

function parseInput(value: unknown, form: boolean): GenerateReportInput | null {
  if (!isRecord(value) || Object.keys(value).some(key => !validKeys.has(key))) return null;
  const wallet = parseBaseAddress(value.wallet);
  const source = value.source;
  const selection = form && source === "audit" ? parseAuditSelection(value.asset, value.from, value.to) : null;
  const bounds = selection ? {} : performanceBounds(value.from, value.to);
  const agentId = value.agentId === undefined || value.agentId === "" ? null : parseAgentId(value.agentId);
  const includeIdentity = form ? value.includeIdentity === "on" : value.includeIdentity === true;
  if (!wallet || (source !== "audit" && source !== "live") || !bounds ||
      value.asset !== undefined && !selection ||
      source === "audit" && (bounds.from !== undefined || bounds.to !== undefined) ||
      agentId === null && value.agentId !== undefined && value.agentId !== "" ||
      value.includeIdentity !== undefined && (form ? value.includeIdentity !== "on" : typeof value.includeIdentity !== "boolean")) return null;
  return { wallet, source, bounds, ...(selection && { auditSelection: selection }),
    agentId: agentId?.toString() ?? null, includeIdentity };
}

export function createProofReportHandler({ store = proofReportStore, generate = generateWalletProof,
  now, explicit = false, payment, liveScans = true, identityPublication = true, generationOpen, reserveDaily,
  backend = now || store !== proofReportStore || generate !== generateWalletProof
    ? createMemoryStore(now) : pilot.store }: {
  store?: ProofReportStore; generate?: typeof generateWalletProof; now?: () => number; explicit?: boolean; backend?: AtomicStore; payment?: PaymentGate;
  liveScans?: boolean; identityPublication?: boolean; generationOpen?: () => Promise<boolean>;
  reserveDaily?: () => Promise<number | null>;
} = {}) {
  const admit = createAdmission(backend, "proof-generate", { ...proofApiLimits.generation, leaseMs: generationLeaseMs });
  const parse = createAdmission(backend, "proof-parse", { requestsPerMinute: 120, concurrency: 8, leaseMs: 8_000 });
  const records = createGenerationRecords(backend);

  return observe("report.generate", async (record, request: Request, access?: BetaFeatures) => {
    const canScanLive = liveScans && (access?.liveScans ?? true);
    const canPublishIdentity = identityPublication && (access?.identityPublication ?? true);
    const type = mediaType(request);
    const form = !explicit && type === "application/x-www-form-urlencoded";
    if (!sameOrigin(request, form)) return failure(403, "origin", form);
    if (!form && type !== "application/json") return failure(415, "invalid", form);
    const disabled = !payment && disabledPaymentResponse(request);
    if (disabled) return disabled;
    const requestedKey = request.headers.get("idempotency-key");
    if (requestedKey !== null && !idempotencyKeyPattern.test(requestedKey)) return failure(400, "invalid", form);
    const release = async (done: () => Promise<void>) => {
      try { await done(); } catch { record("storage-release-failed"); }
    };

    type Started = Extract<Awaited<ReturnType<typeof records.acquire>>, { status: "started" }>;
    let attempt: Started | undefined;
    let done = false;
    let releaseAdmission: (() => Promise<void>) | undefined;
    let scopedQuery: ReturnType<typeof auditReportQuery> | undefined;
    try {
      const parsing = await parse();
      if (!parsing.release) return failure(429, "busy", form, parsing.retry);
      let body;
      try { body = await readInputs(request, proofApiLimits.generationBytes, proofApiLimits.bodyTimeoutMs, form); }
      finally { await release(parsing.release); }
      if ("status" in body) {
        const status = !explicit && !request.headers.has("content-length") && body.status === 413 ? 400 : body.status;
        return failure(status, "invalid", form);
      }
      const parsed = parseInput(body.value, form);
      if (!parsed) return failure(400, "invalid", form, undefined,
        form && isRecord(body.value) && ("asset" in body.value || body.value.source === "audit" &&
          Boolean(body.value.from || body.value.to)) ? { source: "audit", asset: "" } : undefined);
      const input = parsed;
      if (input.auditSelection) scopedQuery = auditReportQuery(input.wallet, input.auditSelection);
      if (!canScanLive && (input.source === "live" || input.agentId !== null)) {
        return failure(liveScans ? 403 : 503, "live-disabled", form, undefined, scopedQuery);
      }
      if (!canPublishIdentity && (input.includeIdentity || input.agentId !== null)) {
        return failure(identityPublication ? 403 : 503, "identity-disabled", form, undefined, scopedQuery);
      }
      if (generationOpen && !await generationOpen()) return failure(503, "generation-paused", form, undefined, scopedQuery);
      if (explicit && isRecord(body.value)) {
        if (input.source === "live" && (input.bounds.from === undefined || input.bounds.to === undefined)) {
          return failure(400, "bounds-required", form);
        }
        if (input.source === "audit" && ("from" in body.value || "to" in body.value) || body.value.agentId === "") {
          return failure(400, "invalid", form);
        }
      }

      const host = request.headers.get("host");
      const identityOrigin = input.includeIdentity ? trustedProfileOrigin(host) : null;
      const fields = [input.wallet, input.source, input.bounds.from ?? null, input.bounds.to ?? null,
        input.agentId, input.includeIdentity, identityOrigin, ...(scopedQuery ? [scopedQuery] : []),
        ...(access && input.includeIdentity && !canScanLive ? ["registry-disabled"] : [])];
      const normalized = [...fields, form];
      async function prepare(paid: boolean) {
        const clientKey = paid ? null : requestedKey;
        const fingerprint = digestKey(JSON.stringify(paid ? normalized : fields));
        const fail = (status: number, code: GenerationError, retry?: number) => failure(status, code, form && !paid, retry, scopedQuery);
        function success(envelope: ProofReport, replayed = false) {
          const { contentHash } = envelope;
          const page = `${proofReportPath}/${contentHash}`;
          const json = `${proofReportApi}/${contentHash}`;
          if (form && !paid) return new Response(null, { status: 303, headers: { ...headers, Location: page } });
          return Response.json({ envelope, links: { page, json } }, { status: 201, headers: {
            ...headers, Location: explicit ? json : page, ...(replayed ? { "Idempotency-Replayed": "true" } : {}),
          } });
        }
        async function existing(state: Awaited<ReturnType<typeof records.lookup>>) {
          if (state.status === "conflict") {
            record("key-conflict");
            return fail(409, "idempotency-conflict");
          }
          if (state.status === "pending") {
            record("duplicate");
            return fail(409, "generation-pending", 5);
          }
          if (state.status === "replay") {
            const envelope = await store.get(state.hash);
            if (!envelope) throw new Error("Completed report unavailable.");
            record("replayed");
            return success(envelope, true);
          }
          return null;
        }

        if (clientKey !== null) {
          const replay = await existing(await records.lookup(clientKey, fingerprint));
          if (replay) return replay;
        }
        const slot = await admit();
        if (!slot.release) return fail(429, "busy", slot.retry);
        releaseAdmission = slot.release;
        const claim = await records.acquire(fingerprint, clientKey);
        if (claim.status !== "started") return await existing(claim) ?? fail(503, "unavailable");
        attempt = claim;
        const retryAfter = await reserveDaily?.();
        if (typeof retryAfter === "number") return fail(429, "daily-budget", retryAfter);
        const result = await generate(input, host, canScanLive);
        if (result.status !== "ready") {
          if (result.status === "scan-unavailable") record("upstream-unavailable");
          return fail(result.status === "scan-unavailable" ? 503 : result.status === "audit-missing" ? 404 : 422, result.status);
        }
        if (!await attempt.active()) throw new Error("Generation lease expired.");
        if (paid) {
          if (!verifyProofReport(result.envelope).ok) return failure(503, "unavailable", false);
        } else {
          const saved = await store.put(result.envelope);
          if (saved === "full") return fail(507, "store-full");
          if (saved === "paused") return fail(503, "generation-paused");
        }
        done = await attempt.finish(result.envelope.contentHash);
        if (!done) throw new Error("Generation lease expired.");
        record("generated");
        return success(result.envelope);
      }

      if (!payment) return await prepare(false);
      return await payment(request, {
        product: "proof", path: explicit ? proofReportGenerate : proofReportApi, input: normalized,
        prepare: () => prepare(true),
        async publish(body) {
          const { envelope } = JSON.parse(body);
          if (!verifyProofReport(envelope).ok || await store.put(envelope) !== "saved") {
            throw new Error("Paid report publication unavailable.");
          }
        },
      });
    } catch {
      record("storage-unavailable");
      return failure(503, "unavailable", form, undefined, scopedQuery);
    } finally {
      if (attempt && !done) {
        const pending = attempt;
        await release(async () => { await pending.finish(null); });
      }
      if (releaseAdmission) await release(releaseAdmission);
    }
  });
}

export async function exportProofReport(hash: string, store = proofReportStore) {
  if (!reportHashPattern.test(hash)) return errorResponse(400, "invalid-hash", "Use a 64-character lowercase SHA-256 hash.");
  let report: ProofReport | null;
  try {
    report = await readPublicProofReport(hash, store);
  } catch {
    return errorResponse(503, "unavailable", "The stored report could not be read or verified.");
  }
  return report ? Response.json(report, { headers: { ...headers, "Content-Disposition": `attachment; filename="agentrail-${hash}.json"` } }) :
    errorResponse(404, "not-found", "No report is stored for this hash.");
}

export function createProofReadAdmission(backend = pilot.store) {
  return createAdmission(backend, "proof-retrieve", { ...proofApiLimits.retrieval, leaseMs: 12_000 });
}

export function createProofExportHandler(store = proofReportStore, now?: () => number,
  backend = now || store !== proofReportStore ? createMemoryStore(now) : pilot.store) {
  const admit = createProofReadAdmission(backend);
  return observe("report.retrieve", async (record, hash: string) => {
    try {
      const slot = await admit();
      if (!slot.release) return failure(429, "busy", false, slot.retry);
      try {
        const response = await exportProofReport(hash, store);
        if (response.status === 503) record("storage-unavailable");
        return response;
      } finally { await slot.release().catch(() => record("storage-release-failed")); }
    } catch {
      record("storage-unavailable");
      return failure(503, "unavailable", false);
    }
  });
}

export function createProofVerificationHandler(now?: () => number, backend = now ? createMemoryStore(now) : pilot.store) {
  const admit = createAdmission(backend, "proof-verify", { ...proofApiLimits.verification, leaseMs: 10_000 });
  return observe("report.verify", async (record, request: Request) => {
    if (!sameOrigin(request)) return failure(403, "origin", false);
    if (mediaType(request) !== "application/json") return errorResponse(415, "invalid", "Use application/json.");
    let slot;
    try { slot = await admit(); }
    catch {
      record("storage-unavailable");
      return failure(503, "unavailable", false);
    }
    if (!slot.release) return failure(429, "busy", false, slot.retry);
    try {
      const body = await readInputs(request, maxVerificationBytes, proofApiLimits.bodyTimeoutMs);
      if ("status" in body) return errorResponse(body.status, "invalid", "Send a valid verification body within the byte and time limits.");
      const { value } = body;
      if (!isRecord(value) || Object.keys(value).length !== 2 || !Object.hasOwn(value, "envelope") ||
          typeof value.expectedHash !== "string" || !reportHashPattern.test(value.expectedHash)) {
        return errorResponse(400, "invalid", "Supply an envelope and a trusted lowercase SHA-256 expectedHash.");
      }
      const result = verifyProofReport(value.envelope, value.expectedHash);
      if (!result.ok) return errorResponse(422, result.reason, result.reason === "hash-mismatch"
        ? "The report digest does not match the expected hash or envelope." : "The envelope fails the v1 report consistency checks.");
      return Response.json({
        valid: true, contentHash: result.envelope.contentHash, verification: "sha256-and-v1-consistency",
        chainReplayed: false, providerCompleteness: result.envelope.report.coverage.providerCompleteness,
      }, { headers });
    } finally {
      await slot.release().catch(() => record("storage-release-failed"));
    }
  });
}
