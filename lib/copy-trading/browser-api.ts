const path = "/api/v1/copy/";
// A read that gets 429 waits for Retry-After (at most 10 s) and tries exactly once more.
// Longer waits (the daily budget) are not retried.
const maxRetryWaitSeconds = 10;
const retryableWaitSeconds = 60;

export class CopyRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); }
}

export const walletSessionFailed = (error: unknown) => error instanceof CopyRequestError &&
  ((error.status === 401 && (error.code === "wallet-session-required" || error.code === "wallet-session-expired")) ||
    (error.status === 409 && error.code === "wallet-session-mismatch"));

// Milliseconds to wait before the single retry, or null for no retry.
export function readRetryDelayMs(retryAfter: string | null) {
  if (retryAfter === null || !/^\d{1,6}$/.test(retryAfter.trim())) return null;
  const seconds = Number(retryAfter.trim());
  return seconds > retryableWaitSeconds ? null : Math.min(seconds, maxRetryWaitSeconds) * 1000;
}

function pause(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    function abort() { clearTimeout(timer); reject(signal!.reason); }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export async function api<T>(resource: string, data?: object, signal?: AbortSignal, wallet?: string): Promise<T> {
  const send = () => fetch(path + resource, {
    cache: "no-store", signal,
    headers: { ...(wallet && { "x-agentrail-wallet": wallet }), ...(data && { "Content-Type": "application/json" }) },
    ...(data && { method: "POST", body: JSON.stringify(data) }),
  });
  let response = await send();
  if (response.status === 429 && !data) {
    const delay = readRetryDelayMs(response.headers.get("Retry-After"));
    if (delay !== null) {
      await pause(delay, signal);
      response = await send();
    }
  }
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new CopyRequestError(result?.error ?? "Copy Trading is temporarily unavailable.", response.status, result?.code);
  return result as T;
}
