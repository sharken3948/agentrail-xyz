import "server-only";

export function mediaType(request: Request) {
  return request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
}

export async function readInputs(request: Request, limit: number, timeoutMs: number, form = false):
  Promise<{ value: unknown } | { status: 400 | 408 | 413 }> {
  const length = request.headers.get("content-length");
  if (length !== null && !/^\d+$/.test(length)) return { status: 400 };
  if (length !== null && Number(length) > limit) return { status: 413 };
  const reader = request.body?.getReader();
  if (!reader) return { status: 400 };
  const buffer = new Uint8Array(limit);
  let used = 0;
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, timeoutMs);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (used + value.length > limit) {
        void reader.cancel().catch(() => {});
        return { status: 413 };
      }
      buffer.set(value, used);
      used += value.length;
    }
    if (expired) return { status: 408 };
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used));
    if (!form) return { value: JSON.parse(raw) as unknown };
    const params = new URLSearchParams(raw);
    if ([...params.keys()].some(key => params.getAll(key).length !== 1)) return { status: 400 };
    return { value: Object.fromEntries(params) };
  } catch {
    return { status: expired ? 408 : 400 };
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}
