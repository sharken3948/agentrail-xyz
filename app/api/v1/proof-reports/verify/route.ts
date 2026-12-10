import { createProofVerificationHandler } from "@/lib/proof-reports/http";
import { ingressFailure } from "@/lib/storage/ingress";
import { publicIngressAllowed } from "@/lib/storage/request-boundary";
import { deployment } from "@/lib/storage/runtime";

export const runtime = "nodejs";
const verify = createProofVerificationHandler();

export async function POST(request: Request) {
  if (!publicIngressAllowed(request.headers, deployment)) {
    return ingressFailure(403, "PILOT_ACCESS_REQUIRED", "Use the canonical Agentrail origin.");
  }
  return verify(request);
}
