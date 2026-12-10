import "server-only";
import { createBaseRpc } from "../base/rpc";
import { scanB20, type ScanParams } from "../b20/evidence";
import { parseBaseAddress } from "./model";

export async function lookupWallet(input: unknown, params: ScanParams) {
  const address = parseBaseAddress(input);
  if (!address) return { status: "invalid" } as const;
  const signal = AbortSignal.timeout(15_000);
  const client = createBaseRpc(signal);
  try {
    if (await client.getChainId() !== 8453) return { status: "unavailable" } as const;
  } catch {
    return { status: "unavailable" } as const;
  }
  return { status: "ready", address, evidence: await scanB20(client, address, params, { signal, windowFingerprint: typeof params.windowFingerprint === "string" ? params.windowFingerprint : true }) } as const;
}
