import "server-only";

import { createHash } from "node:crypto";
import type { Address, Hex } from "viem";
import { settlement } from "../b20/venues";
import { isRecord } from "../identity/profile";
import { parseBaseAddress } from "../wallets/model";

export const network = "eip155:8453";
export const usdc = settlement.address;
export const quoteLifetimeSeconds = 120;
export const timeoutSeconds = 60;
export const quoteIdPattern = /^[a-f0-9]{32}$/;
export const hashPattern = /^0x[0-9a-f]{64}$/i;
export const uint = /^(?:0|[1-9][0-9]{0,13})$/;
export function disabledPaymentResponse(request: Request) {
  if (!request.headers.has("PAYMENT-SIGNATURE")) return null;
  return Response.json({ error: { code: "payment-disabled", message: "Payment processing is disabled. Keep the original authorization." } },
    { status: 503, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

export type Product = "reconciliation" | "proof" | "wallet-refresh";
export const prices = { reconciliation: "20000", proof: "50000" } as const;
export type Authorization = { from: Address; to: Address; value: string; validAfter: string; validBefore: string; nonce: Hex };
export type Requirements = ReturnType<typeof requirements>;
export type Resource = { url: string; description: string; mimeType: "application/json" };
export type Payload = { x402Version: 2; resource: Resource; accepted: Requirements; payload: { signature: Hex; authorization: Authorization } };
export type FacilitatorRequest = { x402Version: 2; paymentPayload: Payload; paymentRequirements: Requirements };
export type Confirmation = { transaction: Hex; payer: Address; requirements: Requirements; nonce: Hex; validAfter: string; validBefore: string };
export type Facilitator = {
  verify(request: FacilitatorRequest): Promise<boolean>;
  settle(request: FacilitatorRequest): Promise<{ status: "submitted"; transaction: Hex } | { status: "rejected" }>;
};
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const encodeHeader = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64");

export function requirements(payTo: Address, amount: string, expires: number, quoteId: string) {
  return { scheme: "exact", network, amount, asset: usdc, payTo, maxTimeoutSeconds: timeoutSeconds,
    extra: { name: "USD Coin", version: "2", assetTransferMethod: "eip3009", paymentFlow: "authorization",
      quoteId, expiresAt: Math.floor(expires / 1000) } } as const;
}

export function decodePayment(header: string) {
  if (header.length > 8192 || !/^[A-Za-z0-9+/]+={0,2}$/.test(header)) return null;
  try {
    const raw = Buffer.from(header, "base64");
    if (raw.toString("base64").replace(/=+$/, "") !== header.replace(/=+$/, "")) return null;
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as unknown;
  } catch { return null; }
}

export function parsePayment(value: unknown) {
  if (!isRecord(value) || value.x402Version !== 2 || !isRecord(value.resource) || !isRecord(value.accepted) ||
      !isRecord(value.payload) || !isRecord(value.payload.authorization) ||
      typeof value.payload.signature !== "string" || !/^0x(?:[0-9a-f]{2}){1,1024}$/i.test(value.payload.signature)) return null;
  const raw = value.payload.authorization;
  const from = parseBaseAddress(raw.from);
  const to = parseBaseAddress(raw.to);
  if (!from || !to || from === to || typeof raw.nonce !== "string" || !hashPattern.test(raw.nonce) ||
      typeof raw.value !== "string" || !uint.test(raw.value) || typeof raw.validAfter !== "string" || !uint.test(raw.validAfter) ||
      typeof raw.validBefore !== "string" || !uint.test(raw.validBefore)) return null;
  const extra = value.accepted.extra;
  if (!isRecord(extra) || typeof extra.quoteId !== "string" || !quoteIdPattern.test(extra.quoteId)) return null;
  return { resourceUrl: value.resource.url, accepted: value.accepted, quoteId: extra.quoteId, signature: value.payload.signature as Hex,
    authorization: { from, to, value: raw.value, validAfter: raw.validAfter, validBefore: raw.validBefore, nonce: raw.nonce.toLowerCase() as Hex } };
}

export function matchesTerms(payment: NonNullable<ReturnType<typeof parsePayment>>, quoted: Requirements, resource: Resource) {
  const { authorization: auth, accepted } = payment;
  const extra = accepted.extra;
  return payment.resourceUrl === resource.url && accepted.scheme === quoted.scheme && accepted.network === network &&
    parseBaseAddress(accepted.asset) === usdc && parseBaseAddress(accepted.payTo) === quoted.payTo &&
    accepted.amount === quoted.amount && accepted.maxTimeoutSeconds === quoted.maxTimeoutSeconds && isRecord(extra) &&
    Object.keys(quoted.extra).every(key => extra[key] === quoted.extra[key as keyof typeof quoted.extra]) &&
    auth.to === quoted.payTo && auth.value === quoted.amount &&
    Number(auth.validBefore) <= quoted.extra.expiresAt && Number(auth.validAfter) < Number(auth.validBefore);
}
