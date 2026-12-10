import "server-only";

import { parseAbi, type Address, type Hex } from "viem";
import { createBaseRpc } from "../base/rpc";
import type { AtomicStore } from "../storage/atomic";
import { confirmation, paymentPrefix, referencePattern, type State } from "./ledger";
import { hashPattern, usdc, type Confirmation } from "./protocol";
import { createReceiptConfirmer } from "./receipt";

const authorizationAbi = parseAbi(["function authorizationState(address authorizer, bytes32 nonce) view returns (bool)"]);
type AuthorizationCheck = Pick<Confirmation, "payer" | "nonce" | "validBefore">;
type ReadOnlyClient = {
  getChainId(): Promise<number>;
  getBlock(input: { blockTag: "finalized" } | { blockNumber: bigint }):
    Promise<{ number: bigint | null; hash: Hex | null; timestamp: bigint }>;
  readContract(input: { address: Address; abi: typeof authorizationAbi; functionName: "authorizationState";
    args: readonly [Address, Hex]; blockHash: Hex; requireCanonical: true }): Promise<boolean>;
};
type Reader = {
  confirm(payment: Confirmation): Promise<"confirmed" | "pending" | "failed">;
  unused(payment: AuthorizationCheck): Promise<Hex | null>;
};
export type Action = { action: "inspect" } | { action: "confirm"; transaction: Hex } | { action: "close-unused" };

export function createUnusedAuthorizationReader(client: () => ReadOnlyClient): Reader["unused"] {
  return async ({ payer, nonce, validBefore }) => {
    try {
      const rpc = client();
      if (await rpc.getChainId() !== 8453) return null;
      const finalized = await rpc.getBlock({ blockTag: "finalized" });
      if (finalized.number === null || !finalized.hash || !hashPattern.test(finalized.hash) ||
        finalized.timestamp < BigInt(validBefore)) return null;
      const block = await rpc.getBlock({ blockNumber: finalized.number });
      if (!block.hash || block.hash.toLowerCase() !== finalized.hash.toLowerCase() ||
          block.number !== finalized.number || block.timestamp !== finalized.timestamp) return null;
      const used = await rpc.readContract({ address: usdc, abi: authorizationAbi, functionName: "authorizationState",
        args: [payer, nonce], blockHash: block.hash, requireCanonical: true });
      return used === false ? finalized.hash : null;
    } catch { return null; }
  };
}

export function createRecoveryReader(client: () => ReturnType<typeof createBaseRpc>): Reader {
  return { confirm: createReceiptConfirmer(client), unused: createUnusedAuthorizationReader(client) };
}

// Operator only. Uses the CDP ledger and read-only evidence, with no facilitator dependency.
export function createPaymentRecovery(backend: AtomicStore, readers: readonly [Reader, Reader]) {
  return async (reference: string, action: Action) => {
    if (!referencePattern.test(reference)) return { status: "invalid-reference" } as const;
    const [locator, id] = reference.split(".");
    const key = paymentPrefix("cdp") + locator;
    const snap = await backend.read(key);
    if (!snap.value) return { status: "missing" } as const;
    const state = JSON.parse(snap.value) as State;
    if (state.terms.extra.quoteId !== id) return { status: "missing" } as const;
    if (action.action === "inspect") {
      const common = { status: state.phase, recipient: state.terms.payTo, amount: state.terms.amount, expires: state.expires };
      if (state.phase === "quoted") return common;
      return { ...common, payer: state.payer, nonce: state.nonce, validBefore: state.validBefore, attemptedAt: state.attemptedAt,
        ...("transaction" in state ? { transaction: state.transaction } : {}),
        ...(state.phase !== "submitting" && state.recovery ? { recovery: state.recovery } : {}),
      };
    }
    if (state.phase !== "submitting" && state.phase !== "pending") return { status: state.phase } as const;
    // A submitting worker may still be waiting for the original CDP response.
    if (snap.time < state.attemptedAt + 30_000) return { status: "awaiting-original-attempt" } as const;
    let next: State;
    if (action.action === "confirm") {
      if (!hashPattern.test(action.transaction) || /^0x0{64}$/i.test(action.transaction)) return { status: "invalid-transaction" } as const;
      const transaction = action.transaction.toLowerCase() as Hex;
      const payment = confirmation(state, transaction);
      const results = await Promise.all(readers.map(reader => reader.confirm(payment)));
      if (!results.every(result => result === "confirmed")) return { status: "evidence-inconclusive" } as const;
      next = { ...state, phase: "confirmed", transaction, recovery: { reviewedAt: snap.time, transaction } };
    } else {
      const [a, b] = await Promise.all(readers.map(reader => reader.unused(state)));
      if (!a || !b || !hashPattern.test(a) || !hashPattern.test(b)) return { status: "evidence-inconclusive" } as const;
      const { prepared, ...closed } = state;
      next = { ...closed, phase: "rejected", recovery: { reviewedAt: snap.time, finalizedBlocks: [a, b] } };
    }
    return { status: await backend.swap(key, snap.value, JSON.stringify(next)) ? next.phase : "state-changed" } as const;
  };
}
