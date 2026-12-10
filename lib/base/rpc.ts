import "server-only";
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";

export function createBaseRpc(signal?: AbortSignal, url = process.env.BASE_RPC_URL?.trim() || "https://mainnet.base.org",
  fetchFn?: typeof fetch) {
  return createPublicClient({
    chain: base,
    ccipRead: false,
    transport: http(url, {
      timeout: signal ? 3_000 : 6_000,
      retryCount: 0,
      fetchFn,
      maxResponseBodySize: 2 * 1024 * 1024,
      fetchOptions: { cache: "no-store", redirect: "error", signal },
    }),
  });
}

export const baseRpc = createBaseRpc();
