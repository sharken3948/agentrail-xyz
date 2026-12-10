import "server-only";

import type { Address, Hex } from "viem";
import type { AtomicStore } from "../storage/atomic";
import { digest, network, quoteIdPattern, type Authorization, type Confirmation, type Requirements, type Resource } from "./protocol";

export type PaymentMode = "mock" | "cdp";
export const paymentPrefix = (mode: PaymentMode) => `x402:${mode}:v2:`;
export const referencePattern = /^(?:key:[a-f0-9]{64}|quote:[a-f0-9]{32})\.[a-f0-9]{32}$/;
export type Quote = { scope: string; fingerprint: string; expires: number; resource: Resource; terms: Requirements };
export type Prepared = { status: number; body: string; location: string | null };
type Attempt = { payer: Address; authorizationHash: string; nonce: Hex; validAfter: string; validBefore: string; attemptedAt: number };
type Staged = Quote & Attempt & { prepared: Prepared };
export type State = (Quote & { phase: "quoted" }) |
  (Staged & { phase: "submitting" }) |
  (Staged & { phase: "pending" | "confirmed" | "delivered"; transaction: Hex; recovery?: RecoveryEvidence }) |
  (Quote & Attempt & { phase: "rejected"; recovery?: RecoveryEvidence });
type RecoveryEvidence = { reviewedAt: number; transaction?: Hex; finalizedBlocks?: readonly [Hex, Hex] };

export function quoteKey(scope: string, clientKey: string | null, quoteId: unknown) {
  if (clientKey !== null) return "key:" + digest(JSON.stringify([scope, clientKey]));
  return typeof quoteId === "string" && quoteIdPattern.test(quoteId) ? "quote:" + quoteId : null;
}

export async function claimAuthorization(store: AtomicStore, mode: PaymentMode, quoteId: string,
  authorization: Authorization, authHash: string) {
  const { from, nonce } = authorization;
  const key = paymentPrefix(mode) + "authorization:" + digest(JSON.stringify([network, from, nonce]));
  const owner = JSON.stringify([quoteId, authHash]);
  const current = await store.read(key);
  if (current.value !== null) return current.value === owner;
  // The marker survives quote expiry, late delivery, and uncertain settlement.
  if (await store.swap(key, null, owner, undefined, Number(authorization.validBefore) * 1_000)) return true;
  return (await store.read(key)).value === owner;
}

export function confirmation(state: Pick<Staged, "payer" | "terms" | "nonce" | "validAfter" | "validBefore">, transaction: Hex): Confirmation {
  return { transaction, payer: state.payer, requirements: state.terms,
    nonce: state.nonce, validAfter: state.validAfter, validBefore: state.validBefore };
}
