import { createBaseRpc } from "../lib/base/rpc";
import { createPaymentRecovery, createRecoveryReader, type Action } from "../lib/payments/recovery";
import { settlementRpcUrl } from "../lib/payments/runtime";
import { pilot } from "../lib/storage/runtime";
import type { Hex } from "viem";

async function main() {
  const [verb, reference, tx, ...extra] = process.argv.slice(2);
  if (!reference || extra.length || (verb === "confirm" ? !tx : !!tx) ||
      !["inspect", "confirm", "close-unused"].includes(verb)) {
    throw new Error("Usage: recover-x402-settlement.ts inspect|confirm|close-unused <reference> [transaction-hash]");
  }
  if (!["off", "recovery"].includes(process.env.AGENTRAIL_X402_MODE ?? "") || process.env.AGENTRAIL_X402_LIVE_ENABLED === "true" ||
      process.env.AGENTRAIL_X402_OPERATOR_RECOVERY !== "1" || pilot.mode !== "shared") {
    throw new Error("Recovery requires operator opt-in, the shared ledger, and payment processing off.");
  }
  const a = settlementRpcUrl(process.env.AGENTRAIL_X402_CONFIRM_RPC_URL);
  const b = settlementRpcUrl(process.env.AGENTRAIL_X402_RECOVERY_RPC_URL);
  if (a.hostname === b.hostname) throw new Error("Configure two independent Base RPC hosts.");
  const reader = (url: URL) => createRecoveryReader(() => createBaseRpc(AbortSignal.timeout(8_000), url.href));
  const action: Action = verb === "confirm" ? { action: "confirm", transaction: tx as Hex } :
    { action: verb === "inspect" ? "inspect" : "close-unused" };
  const result = await createPaymentRecovery(pilot.store, [reader(a), reader(b)])(reference, action);
  console.log(JSON.stringify(result));
  if (action.action === "confirm" && result.status !== "confirmed" && result.status !== "delivered" ||
      action.action === "close-unused" && result.status !== "rejected" ||
      action.action === "inspect" && ["invalid-reference", "missing"].includes(result.status)) process.exitCode = 1;
}

main().catch(() => {
  console.error("Recovery unavailable. Check operator opt-in, shared backend, action arguments, and independent read-only RPC configuration.");
  process.exitCode = 1;
});
