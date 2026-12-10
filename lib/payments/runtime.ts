import "server-only";

import { createBaseRpc } from "../base/rpc";
import { pilot } from "../storage/runtime";
import { createCdpFacilitator } from "./cdp";
import { createPaymentGate } from "./gate";
import { createMockFacilitator, mockTransaction } from "./mock";
import { prices, uint } from "./protocol";
import { createReceiptConfirmer } from "./receipt";
import { mockRecipient, recipientFromPublicKey } from "./recipient";

type Env = Record<string, string | undefined>;
export function resolvePaymentGate(env: Env = process.env, storage = pilot) {
  const mode = env.AGENTRAIL_X402_MODE ?? "off";
  if (mode === "off") return undefined;
  if (mode !== "mock" && mode !== "cdp" && mode !== "recovery") throw new Error("Invalid Agentrail x402 mode.");
  const price = (name: string, defaultAmount: string) => {
    const value = env[name] ?? defaultAmount;
    if (!uint.test(value) || BigInt(value) === BigInt(0)) throw new Error("Use a strictly positive USDC atomic-unit price.");
    return value;
  };
  const amounts = { reconciliation: price("AGENTRAIL_X402_RECONCILIATION_UNITS", prices.reconciliation),
    proof: price("AGENTRAIL_X402_PROOF_UNITS", prices.proof) };
  if (mode === "mock") {
    const origin = env.AGENTRAIL_ORIGIN ?? "http://localhost:3000";
    if (storage.mode !== "local" || !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      throw new Error("Mock x402 is restricted to local storage and a loopback origin.");
    }
    return createPaymentGate({ mode, origin, recipient: mockRecipient, prices: amounts, backend: storage.store,
      facilitator: createMockFacilitator(),
      async confirm({ transaction, payer, nonce, requirements }) {
        return transaction === mockTransaction(payer, requirements.payTo, nonce) ? "confirmed" : "failed";
      },
    });
  }
  const origin = env.AGENTRAIL_ORIGIN;
  if (storage.mode !== "shared" || !origin || !origin.startsWith("https://") ||
      !/^[a-f0-9]{64}$/.test(env.AGENTRAIL_INGRESS_TOKEN ?? "")) throw new Error("x402 requires the shared pilot gateway.");
  if (mode === "recovery") {
    if (env.AGENTRAIL_X402_LIVE_ENABLED === "true") throw new Error("Turn off live payments for recovery-only delivery.");
    return createPaymentGate({ mode: "cdp", origin, prices: amounts, backend: storage.store });
  }
  if (env.AGENTRAIL_X402_LIVE_ENABLED !== "true") throw new Error("Live x402 requires explicit activation.");
  const recipient = recipientFromPublicKey(env.AGENTRAIL_X402_RECIPIENT_XPUB ?? "");
  const rpc = settlementRpcUrl(env.AGENTRAIL_X402_CONFIRM_RPC_URL);
  const facilitator = createCdpFacilitator(env.CDP_API_KEY_ID ?? "", env.CDP_API_KEY_SECRET ?? "");
  return createPaymentGate({ mode, origin, recipient, prices: amounts, backend: storage.store, facilitator,
    confirm: createReceiptConfirmer(() => createBaseRpc(AbortSignal.timeout(4_000), rpc.href)),
  });
}

export function settlementRpcUrl(value?: string) {
  let rpc: URL;
  try { rpc = new URL(value ?? ""); }
  catch { throw new Error("Configure a dedicated HTTPS Base settlement reader."); }
  if (rpc.protocol !== "https:" || rpc.username || rpc.password || rpc.hash) throw new Error("Configure a dedicated HTTPS Base settlement reader.");
  return rpc;
}
