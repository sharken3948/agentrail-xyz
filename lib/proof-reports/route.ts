import "server-only";

import { resolvePaymentGate } from "../payments/runtime";
import { requirePilotIngress } from "../storage/ingress";
import { createDailyReportBudget, reportGenerationOpen } from "../storage/report-admission";
import { deployment, pilot } from "../storage/runtime";
import { createProofReportHandler } from "./http";

const hostedBudget = deployment.kind === "hosted" ? {
  generationOpen: () => reportGenerationOpen(pilot.store),
  reserveDaily: createDailyReportBudget(pilot.store, deployment.reports.perDay),
} : {};

export function proofGenerationRoute(explicit = false) {
  const { liveScans, identityPublication } = deployment.features;
  return requirePilotIngress(createProofReportHandler({
    explicit, liveScans, identityPublication, payment: resolvePaymentGate(), ...hostedBudget,
  }), "reportGeneration");
}
