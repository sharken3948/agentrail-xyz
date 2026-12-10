import "server-only";

import { randomBytes } from "node:crypto";
import { createAdmission } from "../storage/admission";
import { updateRecord, type AtomicStore } from "../storage/atomic";
import { idempotencyKeyPattern } from "../proof-reports/generation-records";
import { claimAuthorization, confirmation, paymentPrefix, quoteKey, type PaymentMode, type Quote, type State } from "./ledger";
import { decodePayment, digest, encodeHeader, matchesTerms, network, parsePayment, requirements, quoteLifetimeSeconds, timeoutSeconds,
  type Confirmation, type Facilitator, type FacilitatorRequest, type Product, type Resource } from "./protocol";
import type { Address, Hex } from "viem";

type Options = {
  mode: PaymentMode;
  origin: string;
  prices: Record<Exclude<Product, "wallet-refresh">, string> & Partial<Record<"wallet-refresh", string>>;
  backend: AtomicStore;
  walletRefresh?: true;
} & ({ facilitator: Facilitator; recipient(quoteId: string): Address;
  confirm(payment: Confirmation): Promise<"confirmed" | "pending" | "failed">;
} | { facilitator?: never; recipient?: never; confirm?: never });

type Work = {
  product: Product; path: string; query?: string; input: unknown;
  mockSubject?: string;
  requester?: string;
  pinnedWalletQuote?: { id: string; amount: string; recipient: Address };
  prepare(intent: PaymentIntent): Promise<Response>;
  publish?(body: string, payment: { payer: Address; transaction: Hex; reference: string }): Promise<void>;
};
export type PaymentIntent = { reference: string; payer: Address; amount: string; recipient: Address;
  nonce: Hex; validAfter: string; validBefore: string; mode: PaymentMode };
export type PaymentGate = (request: Request, work: Work) => Promise<Response>;
const maxResponseBytes = 256 * 1024;

export function createPaymentGate(options: Options): PaymentGate {
  const { mode, backend, facilitator, recipient, origin } = options;
  const admit = createAdmission(backend, `x402-${mode}`, { requestsPerMinute: 120, concurrency: 8, leaseMs: 120_000 });

  return async (request, work) => {
    const headers = new Headers({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "Agentrail-Payment-Mode": facilitator ? mode : "recovery" });
    if (work.product === "reconciliation") {
      headers.set("Access-Control-Allow-Origin", "*");
      headers.set("Access-Control-Expose-Headers", "PAYMENT-REQUIRED, PAYMENT-RESPONSE, Retry-After, Agentrail-Payment-Mode, Agentrail-Payment-Recovery");
    }
    function error(status: number, code: string, message: string, retry?: number) {
      if (retry !== undefined) headers.set("Retry-After", String(retry));
      return Response.json({ error: { code, message } }, { status, headers });
    }
    const pending = () => error(503, "settlement-pending", "Settlement is pending. Retry with the same authorization and idempotency key.", 5);
    const uncertain = () => error(503, "settlement-uncertain", "Settlement requires reconciliation. Keep the original authorization and contact the pilot operator.", 30);
    function challenge(quote: Quote, message = "Payment required.") {
      headers.set("Agentrail-Payment-Recovery", `${quoteKey(quote.scope, clientKey, quote.terms.extra.quoteId)}.${quote.terms.extra.quoteId}`);
      headers.set("PAYMENT-REQUIRED", encodeHeader({ x402Version: 2, error: message, resource: quote.resource, accepts: [quote.terms] }));
      return error(402, "payment-required", message);
    }

    if (work.product === "wallet-refresh" && (mode === "cdp" && (!options.walletRefresh || !work.requester) ||
        !options.prices[work.product])) {
      return error(503, "purchase-disabled", "Wallet refresh checkout is disabled.");
    }
    const subject = work.product === "wallet-refresh" && work.requester ? work.requester :
      mode === "mock" ? work.mockSubject ?? "local" : request.headers.get("agentrail-pilot-subject");
    if (!subject || mode === "cdp" && !/^[A-Za-z0-9_-]{16,128}$/.test(subject)) {
      return error(403, "pilot-access-required", "An authenticated pilot gateway subject is required.");
    }
    const scope = digest(subject);
    const clientKey = request.headers.get("idempotency-key");
    if (clientKey !== null && !idempotencyKeyPattern.test(clientKey)) return error(400, "invalid-idempotency-key", "Use a valid Idempotency-Key.");
    const signatureHeader = request.headers.get("payment-signature");
    const payment = signatureHeader === null ? null : parsePayment(decodePayment(signatureHeader));
    if (signatureHeader !== null && !payment) return error(400, "invalid-payment", "Send a valid x402 v2 PAYMENT-SIGNATURE.");
    if (!payment && !recipient) return error(503, "purchase-disabled", "Only previously confirmed payments can be recovered.");
    const pinned = work.product === "wallet-refresh" ? work.pinnedWalletQuote : undefined;
    const resource: Resource = {
      url: origin + work.path + (work.query ? "?" + work.query : ""),
      description: work.product === "proof" ? "Generate an Agentrail proof report" :
        pinned ? "Seven-Day Verified B20 Trading Report" :
        work.product === "wallet-refresh" ? "Queue one pinned Agentrail wallet refresh" : "Reconcile one B20 evidence page",
      mimeType: "application/json",
    };
    const fingerprint = digest(JSON.stringify([request.method, resource.url, work.input]));
    const prefix = paymentPrefix(mode);
    const locator = quoteKey(scope, clientKey, payment?.quoteId);
    let key = locator === null ? prefix + "clock" : prefix + locator;
    const authorizationHash = payment ? digest(JSON.stringify([payment.authorization, payment.signature.toLowerCase()])) : null;
    let release: (() => Promise<void>) | undefined;
    try {
      function offer(now: number): State {
        const expires = now + quoteLifetimeSeconds * 1_000;
        const id = pinned?.id ?? randomBytes(16).toString("hex");
        const price = pinned?.amount ?? options.prices[work.product];
        if (!recipient || !price) throw new Error("Purchase disabled.");
        return { scope, fingerprint, expires, resource,
          terms: requirements(pinned?.recipient ?? recipient(id), price, expires, id), phase: "quoted" };
      }
      // By key, one worker executes a paid request. The durable submission checkpoint is a second fence.
      const slot = await admit(clientKey || payment ? key : undefined);
      if (!slot.release) return error(429, "payment-busy", "Payment processing is at capacity.", slot.retry);
      release = slot.release;

      if (!payment) {
        if (!clientKey) {
          const { time } = await backend.read(prefix + "clock");
          const quote = offer(time);
          key = prefix + "quote:" + quote.terms.extra.quoteId;
          if (!await backend.swap(key, null, JSON.stringify(quote), quoteLifetimeSeconds * 1_000, quote.expires)) {
            return error(503, "payment-unavailable", "A payment quote could not be created.");
          }
          return challenge(quote);
        }
        const quote = await updateRecord<State>(backend, key, (value, now) => {
          if (value !== null) return { result: value as State };
          const record = offer(now);
          return { result: record, value: record, ttlMs: quoteLifetimeSeconds * 1_000, before: record.expires };
        });
        if (quote.scope !== scope || quote.fingerprint !== fingerprint) {
          return error(409, "idempotency-conflict", "This key is bound to another request.");
        }
        if (quote.phase !== "quoted") return error(409, "payment-recorded", "Retry with the original PAYMENT-SIGNATURE.");
        return challenge(quote);
      }

      if (!locator) return error(400, "quote-unavailable", "The quote expired or is unknown. Request fresh payment requirements.");
      const snapshot = await backend.read(key);
      if (!snapshot.value) return error(400, "quote-unavailable", "The quote expired or is unknown. Request fresh payment requirements.");
      let state = JSON.parse(snapshot.value) as State;
      let encoded = snapshot.value;
      if (state.scope !== scope || state.fingerprint !== fingerprint || !matchesTerms(payment, state.terms, resource)) {
        return error(400, "payment-mismatch", "Payment does not match this resource and its quoted terms.");
      }
      if (state.phase !== "quoted" && state.authorizationHash !== authorizationHash) {
        return error(409, "payment-replay-mismatch", "Retry with the original PAYMENT-SIGNATURE.");
      }
      headers.set("Agentrail-Payment-Recovery", `${locator}.${state.terms.extra.quoteId}`);

      async function transition(next: State, before?: number) {
        const value = JSON.stringify(next);
        if (!await backend.swap(key, encoded, value, undefined, before)) return false;
        encoded = value;
        state = next;
        return true;
      }

      const payer = payment.authorization.from;
      const receipt = (success: boolean, transaction: Hex | "", reason?: string) =>
        encodeHeader({ success, transaction, network, payer, amount: state.terms.amount, ...(reason ? { errorReason: reason } : {}) });
      const rejected = () => {
        headers.set("PAYMENT-RESPONSE", receipt(false, "", "invalid_transaction_state"));
        return error(402, "payment-rejected", "Settlement failed. Use a fresh quote for a new attempt.");
      };

      if (state.phase === "quoted") {
        if (!facilitator) return error(503, "purchase-disabled", "Only previously confirmed payments can be recovered.");
        const end = Math.min(Number(payment.authorization.validBefore) * 1_000, state.expires);
        const now = Math.floor(snapshot.time / 1_000);
        if (now <= Number(payment.authorization.validAfter) || end - snapshot.time < 6_000 ||
            Number(payment.authorization.validBefore) > now + timeoutSeconds + 5) {
          return challenge(state, "Payment authorization is expired, too close to expiry, or not yet valid.");
        }

        const facilitatorRequest: FacilitatorRequest = { x402Version: 2, paymentRequirements: state.terms, paymentPayload: {
          x402Version: 2, resource, accepted: state.terms, payload: { signature: payment.signature, authorization: payment.authorization },
        } };
        if (!await facilitator.verify(facilitatorRequest)) return challenge(state, "Payment authorization was rejected.");
        if (!await claimAuthorization(backend, mode, state.terms.extra.quoteId, payment.authorization, authorizationHash!)) {
          return error(409, "authorization-claimed", "The authorization nonce has already been claimed or the payment window ended.");
        }

        // Work is bounded by the existing API admission controls. A failed result is never charged.
        const result = await work.prepare({ reference: `${locator}.${state.terms.extra.quoteId}`, payer, mode,
          amount: state.terms.amount, recipient: state.terms.payTo, nonce: payment.authorization.nonce,
          validAfter: payment.authorization.validAfter, validBefore: payment.authorization.validBefore });
        if (result.status !== (work.product === "proof" ? 201 : work.product === "wallet-refresh" ? 202 : 200)) {
          headers.forEach((value, name) => result.headers.set(name, value));
          return result;
        }
        const body = await result.text();
        if (Buffer.byteLength(body) > maxResponseBytes) return error(503, "payment-unavailable", "The prepared response exceeds the safe delivery limit.");
        const prepared = { status: result.status, body, location: result.headers.get("location") };
        const { nonce, validAfter, validBefore } = payment.authorization;
        const submitting: State = { ...state, phase: "submitting", payer, nonce, validAfter, validBefore,
          authorizationHash: authorizationHash!, prepared, attemptedAt: (await backend.read(key)).time };
        // The ledger commits that settlement will be attempted before contacting the facilitator.
        if (!await transition(submitting, end - 5_000)) return error(409, "payment-window-ended", "The quote changed or expired before settlement.");
        let settlement;
        try { settlement = await facilitator.settle(facilitatorRequest); }
        catch { return uncertain(); }
        if (settlement.status === "rejected") {
          const { prepared: discarded, ...withoutResult } = submitting;
          return await transition({ ...withoutResult, phase: "rejected" }) ? rejected() : uncertain();
        }
        if (!await transition({ ...submitting, phase: "pending", transaction: settlement.transaction })) return uncertain();
      }

      // Use the committed record after transitions. The request can resume even after authorization expiry.
      let updated = JSON.parse(encoded) as State;
      if (updated.phase === "submitting") return uncertain();
      if (updated.phase === "rejected") return rejected();
      if (updated.phase === "pending") {
        if (!options.confirm) return uncertain();
        const status = await options.confirm(confirmation(updated, updated.transaction));
        if (status === "pending") {
          headers.set("PAYMENT-RESPONSE", receipt(false, updated.transaction, "settlement_pending"));
          return pending();
        }
        // A contradictory receipt is held for operator reconciliation.
        if (status === "failed") return uncertain();
        if (!await transition({ ...updated, phase: "confirmed" })) return pending();
        updated = JSON.parse(encoded) as State;
      }
      if (updated.phase === "confirmed") {
        // Store a paid proof at its public digest only after independent confirmation.
        await work.publish?.(updated.prepared.body, { payer: updated.payer, transaction: updated.transaction,
          reference: `${locator}.${updated.terms.extra.quoteId}` });
        if (!await transition({ ...updated, phase: "delivered" })) return pending();
        updated = JSON.parse(encoded) as State;
      }
      if (updated.phase !== "delivered") return uncertain();
      headers.set("PAYMENT-RESPONSE", receipt(true, updated.transaction));
      headers.set("Content-Type", "application/json");
      if (updated.prepared.location) headers.set("Location", updated.prepared.location);
      return new Response(updated.prepared.body, { status: updated.prepared.status, headers });
    } catch {
      return error(503, "payment-unavailable", "Payment processing is unavailable. Keep the original payment authorization.", 5);
    } finally {
      await release?.().catch(() => {});
    }
  };
}
