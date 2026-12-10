import { proofGenerationRoute } from "@/lib/proof-reports/route";

export const runtime = "nodejs";
export const maxDuration = 45;
export const POST = proofGenerationRoute(true);
