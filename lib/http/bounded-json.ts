import "server-only";

// Bounds the decoded body as well as any declared length. The caller owns its deadline.
export async function readBoundedJson(response: Pick<Response, "headers" | "body">, limit: number): Promise<unknown> {
  const length = response.headers.get("content-length");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing upstream response.");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) throw new Error("Upstream response too large.");
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new Error("Upstream response too large.");
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total))) as unknown;
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}
