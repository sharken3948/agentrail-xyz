import "server-only";

export type Operation = "report.generate" | "report.retrieve" | "report.verify" | "wallet.ownership" | "b20.reconcile";
type Event = { event: "agentrail.api"; operation: Operation; status: number; durationMs: number; outcome?: Outcome };
type Outcome = "generated" | "replayed" | "duplicate" | "key-conflict" | "storage-unavailable" | "storage-release-failed" | "upstream-unavailable";

export function observe<Args extends unknown[]>(operation: Operation,
  handler: (record: (outcome: Outcome) => void, ...args: Args) => Promise<Response>,
  emit: (event: Event) => void = event => { if (process.env.AGENTRAIL_API_METRICS === "1") console.info(JSON.stringify(event)); },
) {
  return async (...args: Args) => {
    const start = performance.now();
    let status = 500;
    let outcome: Outcome | undefined;
    try {
      const response = await handler(value => { outcome = value; }, ...args);
      status = response.status;
      return response;
    } finally {
      try { emit({ event: "agentrail.api", operation, status, durationMs: Math.round(performance.now() - start), outcome }); }
      catch { /* Telemetry must not affect the response. */ }
    }
  };
}
