const path = "/api/v1/copy/";

export class CopyRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); }
}

export const walletSessionFailed = (error: unknown) => error instanceof CopyRequestError &&
  ((error.status === 401 && (error.code === "wallet-session-required" || error.code === "wallet-session-expired")) ||
    (error.status === 409 && error.code === "wallet-session-mismatch"));

export async function api<T>(resource: string, data?: object, signal?: AbortSignal, wallet?: string): Promise<T> {
  const response = await fetch(path + resource, {
    cache: "no-store", signal,
    headers: { ...(wallet && { "x-agentrail-wallet": wallet }), ...(data && { "Content-Type": "application/json" }) },
    ...(data && { method: "POST", body: JSON.stringify(data) }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new CopyRequestError(result?.error ?? "Copy Trading is temporarily unavailable.", response.status, result?.code);
  return result as T;
}

