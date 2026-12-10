export const maxMarketRpcMethods = 32;
const marketMethods = new Set(["eth_chainId", "eth_getBlockByNumber", "eth_blockNumber", "eth_call",
  "eth_getBalance", "eth_estimateGas", "eth_feeHistory", "eth_maxPriorityFeePerGas", "eth_gasPrice"]);

// A JSON-RPC batch still charges individual methods. Reserve before starting each batch.
export function boundedMarketFetch(transport: typeof fetch = fetch, maximum = maxMarketRpcMethods): typeof fetch {
  let remaining = maximum;
  return (url, init) => {
    if (typeof init?.body !== "string") throw new Error("Invalid market RPC request.");
    const request: unknown = JSON.parse(init.body);
    const methods = Array.isArray(request) ? request : [request];
    if (methods.some(item => !item || typeof item !== "object" || !marketMethods.has(item.method))) {
      throw new Error("Unsupported market RPC method.");
    }
    const count = methods.length;
    if (count < 1 || count > remaining) throw new Error("Market RPC budget exhausted.");
    remaining -= count;
    return transport(url, init);
  };
}
