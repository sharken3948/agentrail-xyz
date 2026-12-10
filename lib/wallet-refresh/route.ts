import "server-only";

import { randomBytes } from "node:crypto";
import type { Hex } from "viem";
import { mediaType, readInputs } from "../http/bounded-request";
import { isRecord } from "../identity/profile";
import type { PaymentGate } from "../payments/gate";
import { mockSignature } from "../payments/mock";
import { decodePayment, digest, encodeHeader, quoteLifetimeSeconds, type Payload, type Requirements, type Resource } from "../payments/protocol";
import { mockRecipient } from "../payments/recipient";
import { idempotencyKeyPattern } from "../proof-reports/generation-records";
import { createAdmission } from "../storage/admission";
import type { AtomicStore } from "../storage/atomic";
import { parseBaseAddress } from "../wallets/model";
import { readPublicWalletEvidence } from "./public-evidence";
import type { RefreshJobs } from "./jobs";

const cookie = "agentrail-refresh-requester";
const sessionPattern = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const maxBody = 1_024;
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
const fail = (status: number, code: string, retry?: number) => retry === undefined ? json({ error: { code } }, status) :
  Response.json({ error: { code } }, { status, headers: { ...headers, "Retry-After": String(retry) } });

function requesterCookie(request: Request, name: string) {
  const matches = (request.headers.get("cookie") ?? "").split(";").map(item => item.trim())
    .filter(item => item.startsWith(name + "="));
  const token = matches.length === 1 ? matches[0].slice(name.length + 1) : "";
  return sessionPattern.test(token) ? token : null;
}

type Options = { jobs: RefreshJobs; origin: string; checkout: { gate: PaymentGate; store: AtomicStore;
  mode?: "mock" | "cdp"; requestsPerMinute?: number } | null;
  report?: { amount: string; fixtureWallet?: string };
  hosted?: { canReadWallet(wallet: string): boolean; authorize(headers: Headers): boolean } };

export function createRefreshRoute({ jobs, origin, checkout, report, hosted }: Options) {
  const path = report ? "/api/v1/wallet-report" : "/api/v1/wallet-refresh";
  const host = new URL(origin).host;
  const secure = origin.startsWith("https:");
  const cookieName = secure ? "__Host-" + cookie : cookie;
  const admit = checkout && createAdmission(checkout.store, "wallet-refresh-request", {
    requestsPerMinute: checkout.requestsPerMinute ?? 40, concurrency: 5, leaseMs: 10_000,
  });
  const admitBody = checkout && createAdmission(checkout.store, "wallet-refresh-body", {
    requestsPerMinute: 100, concurrency: 8, leaseMs: 8_000,
  });
  const admitRequester = (requester: string) => createAdmission(checkout!.store, "wallet-refresh-requester:" + requester,
    { requestsPerMinute: 3, concurrency: 1, leaseMs: 10_000 })();
  return {
    async GET(request: Request) {
      if (request.headers.get("host") !== host) return fail(403, "invalid-host");
      const query = new URL(request.url).searchParams;
      const wallet = parseBaseAddress(query.get("wallet"))?.toLowerCase();
      if (!wallet) return fail(400, "invalid-wallet");
      if (hosted && !hosted.canReadWallet(wallet)) return fail(404, "wallet-unavailable");
      const jobId = query.get("job");
      try {
        if (jobId === null) {
          const state = hosted ? await readPublicWalletEvidence(jobs, wallet).then(value => report ? value.published : value.forward)
            : await (report ? jobs.publicReport(wallet) : jobs.public(wallet));
          if (hosted && report && state && "report" in state && state.report?.source === "historical-fixture" &&
              !hosted.authorize(request.headers)) return fail(404, "wallet-unavailable");
          return state ? json(state) : fail(404, "wallet-unavailable");
        }
        if (hosted && !hosted.authorize(request.headers)) return fail(404, "job-unavailable");
        if (jobId !== "latest" && !uuid.test(jobId)) return fail(404, "job-unavailable");
        const token = requesterCookie(request, cookieName);
        const job = token && await jobs.privateJob(wallet, jobId, digest(token), Boolean(report));
        return job ? json(job) : fail(404, "job-unavailable");
      } catch { return fail(503, "refresh-unavailable"); }
    },
    async POST(request: Request) {
      if (!checkout || !admit || !admitBody || report && checkout.mode !== "mock") return fail(503, "checkout-disabled");
      if (request.headers.get("host") !== host || request.headers.get("origin") !== origin) return fail(403, "invalid-origin");
      if (hosted && !hosted.authorize(request.headers)) return fail(403, "pilot-access-required");
      if (mediaType(request) !== "application/json") return fail(415, "json-required");
      try {
        const bodySlot = await admitBody();
        if (!bodySlot.release) return Response.json({ error: { code: "refresh-busy" } },
          { status: 429, headers: { ...headers, "Retry-After": String(bodySlot.retry) } });
        const parsed = await readInputs(request, maxBody, 3_000).finally(() => bodySlot.release().catch(() => {}));
        if ("status" in parsed) return fail(parsed.status, parsed.status === 408 ? "request-timeout" :
          parsed.status === 413 ? "request-too-large" : "invalid-request");
        const input = parsed.value;
        const wallet = isRecord(input) && parseBaseAddress(input.wallet)?.toLowerCase();
        if (!isRecord(input) || !wallet) return fail(400, "invalid-wallet");
        if (hosted && !hosted.canReadWallet(wallet)) return fail(404, "wallet-unavailable");
        if (report?.fixtureWallet && report.fixtureWallet !== wallet) return fail(404, "wallet-unavailable");
        const token = requesterCookie(request, cookieName);
        if (input.action === "request") {
          if (Object.keys(input).some(key => key !== "action" && key !== "wallet") || request.headers.has("payment-signature")) {
            return fail(400, "invalid-request");
          }
          const key = request.headers.get("idempotency-key");
          if (!key || !idempotencyKeyPattern.test(key)) return fail(400, "invalid-idempotency-key");
          if (!token) {
            const response = fail(428, "requester-session-required");
            response.headers.set("Set-Cookie", `${cookieName}=${randomBytes(32).toString("hex")}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${secure ? "; Secure" : ""}`);
            return response;
          }
          const subject = digest(token);
          const slot = await admit(subject);
          if (!slot.release) return fail(429, "refresh-busy", slot.retry);
          try {
            const requesterSlot = await admitRequester(subject);
            if (!requesterSlot.release) return fail(429, "requester-quota", requesterSlot.retry);
            try {
              const result = await jobs.request(wallet, subject, key, report && (id => ({
                amount: report.amount, recipient: mockRecipient(id.replaceAll("-", "")),
              })));
              return result.code === "ok" ? json(result.job, 202) :
                fail(result.code === "busy" ? 409 : 404, result.code);
            } finally { await requesterSlot.release().catch(() => {}); }
          } finally { await slot.release().catch(() => {}); }
        }
        if (input.action !== "checkout" || typeof input.job !== "string" || !uuid.test(input.job) ||
            Object.keys(input).some(key => !["action", "wallet", "job", "mockPayer"].includes(key))) {
          return fail(400, "invalid-request");
        }
        if (!token) return fail(404, "job-unavailable");
        const subject = digest(token);
        const job = await jobs.privateJob(wallet, input.job, subject, Boolean(report));
        if (!job) return fail(404, "job-unavailable");
        if (!job.target || job.phase === "expired" || job.phase === "failed" && !job.payer) return fail(409, "quote-unavailable");
        const signature = request.headers.get("payment-signature");
        const mockPayer = input.mockPayer === undefined ? null : parseBaseAddress(input.mockPayer);
        if (input.mockPayer !== undefined && (!mockPayer || signature !== null || checkout.mode === "cdp")) {
          return fail(400, "invalid-mock-payer");
        }
        if (signature === null && (job.payer || job.phase === "paying")) return json(job, 202);
        if (report && (!job.period || !job.reportTerms ||
            job.period.source !== (report.fixtureWallet ? "historical-fixture" : "base"))) return fail(409, "quote-unavailable");
        const query = new URLSearchParams({ wallet, job: job.id }).toString();
        const work: Parameters<PaymentGate>[1] = {
          product: "wallet-refresh", path, query, requester: subject,
          input: job.period && job.reportTerms ? [wallet, job.id, job.period, job.reportTerms] :
            [wallet, job.id, job.opening.block, job.opening.hash, job.target.block, job.target.hash],
          ...(job.reportTerms && { pinnedWalletQuote: { id: job.id.replaceAll("-", ""), ...job.reportTerms } }),
          async prepare(intent) {
            return await jobs.reservePayment(wallet, job.id, subject, intent) ? json({ id: job.id, wallet }, 202) :
              fail(409, "quote-unavailable");
          },
          async publish(_, { payer, transaction, reference }) {
            if (!await jobs.authorize(wallet, job.id, subject, payer, transaction, reference)) throw new Error("Refresh payment fence changed.");
          },
        };
        const send = async (payment: string | null) => {
          const response = await checkout.gate(new Request(origin + path + "?" + query, {
            method: "POST", headers: { "Idempotency-Key": job.id, ...(payment !== null && { "Payment-Signature": payment }) },
          }), work);
          if (checkout.mode !== "cdp" && response.status === 402 && response.headers.has("payment-response")) {
            const rejected = await response.clone().json();
            if (rejected?.error?.code === "payment-rejected") await jobs.rejectPayment(wallet, job.id, subject);
          }
          return response;
        };
        const response = await send(signature);
        if (!mockPayer || response.status !== 402) return response;
        const challenge = response.headers.get("payment-required");
        const quote = challenge && decodePayment(challenge) as { resource: Resource; accepts: Requirements[] } | null;
        if (!quote || !quote.accepts?.[0]) return response;
        const [accepted] = quote.accepts;
        const issued = accepted.extra.expiresAt - quoteLifetimeSeconds;
        const authorization = { from: mockPayer, to: accepted.payTo, value: accepted.amount,
          validAfter: String(issued - 1), validBefore: String(issued + 60),
          nonce: `0x${digest(JSON.stringify([job.id, accepted.extra.quoteId, mockPayer]))}` as Hex };
        const payment: Payload = { x402Version: 2, resource: quote.resource, accepted,
          payload: { authorization, signature: mockSignature(authorization) } };
        return await send(encodeHeader(payment));
      } catch { return fail(503, "refresh-unavailable"); }
    },
  };
}
