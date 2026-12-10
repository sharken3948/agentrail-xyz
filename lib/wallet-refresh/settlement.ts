import "server-only";

import type { Address, Hex } from "viem";
import { createBaseRpc } from "../base/rpc";
import { createCdpFacilitator } from "../payments/cdp";
import { createPaymentGate } from "../payments/gate";
import { confirmation, paymentPrefix, quoteKey, referencePattern, type PaymentMode, type State } from "../payments/ledger";
import { createMockFacilitator, mockTransaction } from "../payments/mock";
import { digest, hashPattern, prices, requirements, uint, type Confirmation, type Facilitator } from "../payments/protocol";
import { createReceiptEvidenceReader, createRefundEvidenceReader, type RefundTransfer } from "../payments/receipt";
import { mockRecipient, recipientFromPublicKey } from "../payments/recipient";
import { createUnusedAuthorizationReader } from "../payments/recovery";
import { settlementRpcUrl } from "../payments/runtime";
import type { AtomicStore } from "../storage/atomic";
import type { RefreshJobs } from "./jobs";

export const pilotCandidate = "100000";
const validHash = (hash: string) => hashPattern.test(hash) && !/^0x0{64}$/i.test(hash);

type Reader = {
  payment: ReturnType<typeof createReceiptEvidenceReader>;
  refund: ReturnType<typeof createRefundEvidenceReader>;
  unused: ReturnType<typeof createUnusedAuthorizationReader>;
};
type Options = {
  store: AtomicStore; jobs: RefreshJobs; mode: PaymentMode; origin: string; amount: string;
  readers: readonly [Reader, Reader]; facilitator: Facilitator; recipient(id: string): Address;
};

export function createRefreshSettlement({ store, jobs, mode, origin, amount, readers, facilitator, recipient }: Options) {
  if (!uint.test(amount) || BigInt(amount) === BigInt(0)) throw new Error("Invalid pilot USDC amount.");
  const pair = async <T>(read: (reader: Reader) => Promise<T>) => Promise.all(readers.map(read));
  async function confirmed(read: (reader: Reader) => ReturnType<Reader["payment"]>) {
    const [a, b] = await pair(read);
    if (a.status === "confirmed" && b.status === "confirmed" && validHash(a.blockHash) &&
        a.blockHash.toLowerCase() === b.blockHash.toLowerCase()) return "confirmed";
    return a.status === "failed" && b.status === "failed" ? "failed" : "pending";
  }
  const confirm = (payment: Confirmation) => confirmed(reader => reader.payment(payment));
  const gate = createPaymentGate({ mode, origin, backend: store, prices: { ...prices, "wallet-refresh": amount },
    walletRefresh: true, recipient, facilitator, confirm });

  async function reconcile(wallet: string, id?: string, knownHash?: Hex) {
    const pending = await jobs.settlement(wallet, id);
    if (!pending || pending.intent.mode !== mode) return "missing";
    const { job, intent, requester } = pending;
    if (!referencePattern.test(intent.reference) || knownHash && !validHash(knownHash)) return "mismatch";
    const [locator, quote] = intent.reference.split(".");
    const scope = digest(requester);
    if (locator !== quoteKey(scope, job.id, quote)) return "mismatch";
    const key = paymentPrefix(mode) + locator;
    const { value, time } = await store.read(key);
    const state = value ? JSON.parse(value) as State : null;
    if (state && (state.scope !== scope || state.terms.extra.quoteId !== quote ||
        state.terms.payTo !== intent.recipient || state.terms.amount !== intent.amount)) return "mismatch";
    if (!state || state.phase === "quoted") {
      // A wallet authorization can also have been broadcast outside the app.
      if (knownHash && mode === "cdp") {
        const transaction = knownHash.toLowerCase() as Hex;
        const result = await confirm({ ...intent, transaction,
          requirements: state?.terms ?? requirements(intent.recipient, intent.amount, Number(intent.validBefore) * 1_000, quote) });
        if (result === "confirmed") {
          return await jobs.authorize(wallet, job.id, requester, intent.payer, transaction, intent.reference) ? "confirmed" : "changed";
        }
      }
      if (!knownHash && time >= Number(intent.validBefore) * 1_000) {
        const unused = mode === "mock" || (await pair(reader => reader.unused(intent))).every(hash => hash && validHash(hash));
        if (unused) return await jobs.closeSettlement(wallet, job.id, intent.reference) ? "closed" : "changed";
      }
      return "pending";
    }
    if (state.payer !== intent.payer || state.nonce !== intent.nonce ||
        state.validAfter !== intent.validAfter || state.validBefore !== intent.validBefore) return "mismatch";
    const recorded = "transaction" in state ? state.transaction : undefined;
    const transaction = (knownHash?.toLowerCase() as Hex | undefined) ?? recorded;
    if (knownHash && recorded && transaction !== recorded) return "mismatch";
    if (transaction && validHash(transaction)) {
      const result = await confirm(confirmation(state, transaction));
      if (result === "confirmed") {
        if (state.phase !== "confirmed" && state.phase !== "delivered") {
          const prepared = "prepared" in state ? state.prepared :
            { status: 202, body: JSON.stringify({ id: job.id, wallet }), location: null };
          const next: State = { ...state, prepared, phase: "confirmed", transaction,
            recovery: { reviewedAt: time, transaction } };
          if (!await store.swap(key, value, JSON.stringify(next))) return "changed";
        }
        return await jobs.authorize(wallet, job.id, requester, state.payer, transaction, intent.reference) ? "confirmed" : "changed";
      }
    }
    if (!knownHash && time >= Math.max(Number(state.validBefore) * 1_000, state.attemptedAt + 30_000)) {
      const [a, b] = await pair(reader => reader.unused(state));
      if (a && b && validHash(a) && validHash(b)) {
        return await jobs.closeSettlement(wallet, job.id, intent.reference) ? "closed" : "changed";
      }
    }
    return "pending";
  }

  async function refund(wallet: string, job: string, verb: "reserve" | "confirm", input: Hex) {
    if (!validHash(input)) return "mismatch";
    const hash = input.toLowerCase() as Hex;
    const [item] = await jobs.refunds(wallet, job);
    if (!item || item.intent.mode !== mode || hash === item.payment) return "mismatch";
    if (item.refundHash && item.refundHash !== hash) return "mismatch";
    if (verb === "reserve") {
      // Fence the exact signed transaction hash before the operator broadcasts.
      const key = `wallet-refresh:refund-tx:${mode}:${hash}`;
      const owner = `${wallet}:${job}`;
      if (!await store.swap(key, null, owner) && (await store.read(key)).value !== owner) return "mismatch";
      return await jobs.setRefund(wallet, job, hash, false) ? "reserved" : "mismatch";
    }
    if (item.refundHash !== hash) return "mismatch";
    if (item.job.refund === "refunded") return "refunded";
    const proof: RefundTransfer = { transaction: hash, from: item.intent.recipient, to: item.intent.payer,
      amount: item.intent.amount };
    if (await confirmed(reader => reader.refund(proof)) !== "confirmed") return "pending";
    return await jobs.setRefund(wallet, job, hash, true) ? "refunded" : "mismatch";
  }

  return { gate, reconcile, refund, amount, mode, store };
}

export function mockRefundHash({ from, to, amount }: Omit<RefundTransfer, "transaction">): Hex {
  // Local deterministic identity only. This is never a signed transaction.
  return mockTransaction(from, to, `0x${BigInt(amount).toString(16).padStart(64, "0")}`);
}

export function localRefreshSettlement(store: AtomicStore, jobs: RefreshJobs, origin: string, amount: string) {
  const blockHash = `0x${"aa".repeat(32)}` as Hex;
  const reader: Reader = {
    async payment({ transaction, payer, nonce, requirements }) {
      return transaction === mockTransaction(payer, requirements.payTo, nonce) ?
        { status: "confirmed", blockHash } : { status: "failed" };
    },
    async refund(input) {
      return input.transaction === mockRefundHash(input) ? { status: "confirmed", blockHash } : { status: "failed" };
    },
    async unused() { return null; },
  };
  return createRefreshSettlement({ store, jobs, mode: "mock", origin, amount, readers: [reader, { ...reader }],
    facilitator: createMockFacilitator(), recipient: mockRecipient });
}

// Prepared adapter for an approved future runtime. All current application
// modes use the mock adapter or the read-only reconciliation constructor.
export function prepareCdpRefresh(store: AtomicStore, jobs: RefreshJobs, origin: string, amount: string,
  env: NodeJS.ProcessEnv, transport: typeof fetch) {
  return createRefreshSettlement({ store, jobs, mode: "cdp", origin, amount, readers: independentBaseReaders(env),
    facilitator: createCdpFacilitator(env.CDP_API_KEY_ID ?? "", env.CDP_API_KEY_SECRET ?? "", transport),
    recipient: recipientFromPublicKey(env.AGENTRAIL_X402_RECIPIENT_XPUB ?? "") });
}

export function independentBaseReaders(env: NodeJS.ProcessEnv): readonly [Reader, Reader] {
  const a = settlementRpcUrl(env.AGENTRAIL_X402_CONFIRM_RPC_URL), b = settlementRpcUrl(env.AGENTRAIL_X402_RECOVERY_RPC_URL);
  if (a.hostname === b.hostname) throw new Error("Use independent Base RPC hosts.");
  const reader = (url: URL) => {
    const client = () => createBaseRpc(AbortSignal.timeout(8_000), url.href);
    return { payment: createReceiptEvidenceReader(client), refund: createRefundEvidenceReader(client),
      unused: createUnusedAuthorizationReader(client) };
  };
  return [reader(a), reader(b)];
}

export function readOnlyCdpRefresh(store: AtomicStore, jobs: RefreshJobs, origin: string, env: NodeJS.ProcessEnv) {
  const { reconcile, refund } = createRefreshSettlement({ store, jobs, mode: "cdp", origin, amount: pilotCandidate,
    readers: independentBaseReaders(env),
    facilitator: { async verify() { return false; }, async settle() { throw new Error("Settlement disabled."); } },
    recipient() { throw new Error("Checkout disabled."); },
  });
  return { reconcile, refund };
}
