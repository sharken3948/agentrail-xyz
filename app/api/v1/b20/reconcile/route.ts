import { createBaseRpc } from "@/lib/base/rpc";
import { createReconciliationHandler, methodNotAllowed } from "@/lib/reconciliation/api";

import { pilot } from "@/lib/storage/runtime";
import { resolvePaymentGate } from "@/lib/payments/runtime";
import { requirePilotIngress } from "@/lib/storage/ingress";

export const runtime = "nodejs";
export const maxDuration = 35;
export const GET = requirePilotIngress(createReconciliationHandler(createBaseRpc, {
  backend: pilot.store, payment: resolvePaymentGate(),
}), "liveScans");
export const POST = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
export const HEAD = methodNotAllowed;

export function OPTIONS() {
  return new Response(null, { status: 204, headers: {
    Allow: "GET, OPTIONS",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "PAYMENT-SIGNATURE, Idempotency-Key, Content-Type",
  } });
}
