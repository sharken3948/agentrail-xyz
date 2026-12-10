import "server-only";
import { createBaseRpc } from "../base/rpc";
import { lookupBaseIdentity } from "../identity/server";
import { scanB20, type ScanParams } from "./evidence";

export async function lookupAgentTransfers(id: unknown, params: ScanParams, expectedWallet?: unknown) {
  const identity = await lookupBaseIdentity(id);
  if (identity.status !== "found") return { identity } as const;
  if (identity.wallet.status !== "present") return { identity } as const;

  const wallet = identity.wallet.value;
  if (expectedWallet !== undefined && (typeof expectedWallet !== "string" || expectedWallet.toLowerCase() !== wallet.toLowerCase())) {
    return { identity, walletChanged: true } as const;
  }

  const signal = AbortSignal.timeout(11_000);
  return { identity, wallet, evidence: await scanB20(createBaseRpc(signal), wallet, params,
    { signal, windowFingerprint: typeof params.windowFingerprint === "string" ? params.windowFingerprint : true }) } as const;
}
