const signalLifetimeMs = 30 * 60_000;

export const sourceSignalExpiresAt = (timestamp: number) => timestamp * 1000 + signalLifetimeMs;

const reasons = {
  "source-expired": "Source signal expired.",
  "source-time-invalid": "The source signal timestamp is invalid or in the future.",
  "source-unconfirmed": "The source trade receipt could not be re-verified at the latest block. Retrying.",
  "strategy-changed": "The strategy is paused, stopped or has changed.",
  "signal-invalid": "The reviewed copy signal does not match the source trade or strategy.",
  "account-mapping": "The account mapping or executor does not match the strategy.",
  "wallet-owner": "The strategy owner is no longer a wallet owner.",
  "wallet-implementation": "The Smart Wallet implementation is unverified.",
  "wallet-policy-owners": "The Smart Wallet owner set does not match the restricted policy.",
  "grant-missing": "The Smart Wallet has no active policy grant.",
  "grant-executor": "The policy grant does not authorize the expected executor.",
  "grant-expired": "The policy grant expired.",
  "grant-limits": "The grant exceeds the controlled pilot limits.",
  "grant-spent": "The policy grant has no budget remaining.",
  "grant-orders-exhausted": "The prepaid execution orders for this grant are used up. Grant again to continue.",
  "order-budget": "The grant or order exceeds the strategy budget.",
  "quote-market": "The quote does not match the audited market or canonical quote block.",
  "quote-expired": "The market quote expired.",
  "signal-consumed": "The policy already consumed this source signal.",
  "journal-scope": "Order belongs to a different account or policy.",
  "journal-conflict": "Conflicting copy transmission.",
  "broadcast-hash": "The RPC returned a different copy transaction hash.",
  "signer-scope": "The pilot transaction target or parameters exceed its allowed scope.",
  "signer-chain": "The executor RPC could not verify the chain or policy.",
  "fee-estimate": "The copy fee estimate is incomplete.",
  "fee-budget": "The copy transaction fee exceeds the pilot estimate budget.",
  "worker-disabled": "The copy review worker requires explicit opt-in and isolated staging storage.",
  "worker-arguments": "Choose once or run and provide one to eight approved strategy owners.",
  "worker-fee-setting": "Set a positive copy fee estimate limit in wei.",
  "worker-policy-setting": "Pilot execution requires a policy address, one owner and the isolated shared journal.",
  "worker-account-rpc": "Bind the pilot owner and configure the Base RPC before execution.",
  "worker-policy-rpc": "The verified Base pilot policy is unavailable.",
  "worker-grant-rpc": "Could not verify the current pilot grant.",
} as const;

export type CopyCheck = keyof typeof reasons;

export class CopyCheckError extends Error {
  constructor(readonly check: CopyCheck) {
    super(reasons[check]);
  }
}

export function sourceSignalTimeCheck(timestamp: number, now: number) {
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp * 1000 > now) return "source-time-invalid";
  if (now >= sourceSignalExpiresAt(timestamp)) return "source-expired";
  return null;
}

export function describeCopyError(error: unknown) {
  return error instanceof CopyCheckError ? { check: error.check, reason: error.message } : { check: "unexpected-error" };
}
