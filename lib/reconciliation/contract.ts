export const reconciliationPath = "/api/v1/b20/reconcile";

export const pilotLimits = {
  requestsPerMinute: 24,
  concurrentRequests: 3,
  maxLogsPerWindow: 2048,
  requestTimeoutMs: 15_000,
} as const;
