import "server-only";

import { randomUUID } from "node:crypto";
import { isAddress, type Hex } from "viem";
import type { PaymentIntent } from "../payments/gate";
import { updateRecord, type AtomicStore } from "../storage/atomic";
import { fulfillsWalletReport, parseWalletAnalysis } from "../wallet-analysis/report";
import { addTotals, emptyTotals, publicRefresh, sameHeader, validRefreshTrades, type Checkpoint, type Header,
  type PublicJob, type PublicRefresh, type PublishedReport, type ReportPeriod, type ReportTerms, type WorkerResult } from "./model";

export const walletPrefix = "wallet-refresh:v1:";
export const span = 120;
export const hourTrialSpan = 18_000;
const leaseMs = 100_000;
const quoteMs = 5 * 60_000;
const jobMs = 20 * 60_000;
const historyMs = 24 * 60 * 60_000;
const maxAttempts = 3;
const maxHistory = 32;
const delay = 3_000;
const settlementHoldMs = 30 * 60_000;
const settlementPollMs = 15_000;
const zero = "0x" + "0".repeat(40);

type Job = PublicJob & { requester: string; idempotency: string; createdAt: number; attempts: number;
  nextAt: number; lease: { token: string; until: number } | null; payment: string | null;
  intent?: PaymentIntent; refundHash?: Hex; refundedAt?: number };
type State = { checkpoint: Checkpoint; quarantined: boolean; publication: PublicRefresh; active: Job | null;
  history: Job[]; wakeAt: number | null; refundsOutstanding?: number;
  report?: { jobId: string; public: PublishedReport } };
export type QueueStore = AtomicStore & { dueWallets(limit: number): Promise<string[]>;
  refundWallets?(limit: number): Promise<string[]> };
type Decision<T> = { result: T } | { result: T; value: State; before?: number };
type Claim = { action: "pin" | "execute"; job: PublicJob; checkpoint: Checkpoint; token: string };
const entry = (value: unknown) => value as State | null;

function eligible(state: State) {
  return !state.quarantined && Object.values(state.checkpoint.bindings).includes(state.checkpoint.wallet) && state.checkpoint.wallet !== zero;
}

function view(job: Job): PublicJob {
  const { id, wallet, phase, opening, target, verifiedThrough, failure, payer, expiresAt } = job;
  const refund = refundStatus(job);
  return { id, wallet, phase, opening, target, verifiedThrough, failure, payer, expiresAt,
    ...(job.maxBlocks && { maxBlocks: job.maxBlocks }), ...(refund && { refund }),
    ...(job.reportTerms && { reportTerms: job.reportTerms, period: job.period, candidatesProcessed: job.candidatesProcessed }) };
}

function validPeriod(period: ReportPeriod) {
  return [period.opening, period.target].every(header => Number.isSafeInteger(header.block) &&
    header.block > 0 && /^0x[0-9a-f]{64}$/.test(header.hash)) &&
    period.target.block > period.opening.block && period.target.block - period.opening.block <= 3_300_000 &&
    Number.isSafeInteger(period.cutoff) && Number.isSafeInteger(period.targetTime) && period.cutoff > 0 &&
    period.targetTime - period.cutoff === 604_800 &&
    (period.source === "base" || period.source === "historical-fixture");
}

function refundStatus(job: Job): PublicJob["refund"] {
  if (job.phase !== "failed" || !job.payment || !job.intent) return undefined;
  return job.refundedAt !== undefined ? "refunded" : job.refundHash ? "awaiting-finality" : "due";
}

const needsRefund = (job: Job) => {
  const status = refundStatus(job);
  return status === "due" || status === "awaiting-finality";
};

function retain(job: Job, now: number) {
  return needsRefund(job) || now - Math.max(job.createdAt, job.refundedAt ?? 0) < historyMs;
}

function withJob(state: State, job: Job, now: number): State {
  if (job.phase === "failed" || job.phase === "complete" || job.phase === "expired") {
    if (job.phase === "failed" && state.report?.jobId === job.id) {
      state = { ...state, report: { ...state.report, public: { ...state.report.public, status: "incomplete" } } };
    }
    const history = [...state.history.filter(item => retain(item, now)), job];
    return { ...state, active: null, wakeAt: null,
      history, refundsOutstanding: history.filter(needsRefund).length };
  }
  const wakeAt = job.phase === "paying" && job.intent ? job.nextAt :
    job.phase === "quoted" || job.phase === "paying" ? job.expiresAt :
    Math.min(job.expiresAt, job.lease?.until ?? job.nextAt);
  return { ...state, active: job, wakeAt };
}

function expire(state: State, now: number) {
  const job = state.active;
  if (!job || job.expiresAt > now || job.phase === "paying" && job.intent) return state;
  const unpaid = job.phase === "pinning" || job.phase === "quoted" || job.phase === "paying";
  return withJob(state, { ...job, phase: unpaid ? "expired" : "failed",
    failure: unpaid ? "quote-expired" : "execution-expired", lease: null }, now);
}

function publicRefreshState(state: State | null) {
  return state ? { eligible: eligible(state), quarantined: state.quarantined,
    result: state.quarantined ? null : state.publication } : null;
}

function publicReportState(state: State | null) {
  return state ? { eligible: eligible(state), report: state.quarantined ? null : state.report?.public ?? null } : null;
}

export function createRefreshJobs(store: QueueStore, maxBlocks = span) {
  if (maxBlocks !== span && maxBlocks !== hourTrialSpan) throw new Error("Unsupported wallet refresh scope.");
  const key = (wallet: string) => walletPrefix + wallet;
  const read = async (wallet: string) => {
    const { value } = await store.read(key(wallet));
    return value === null ? null : entry(JSON.parse(value));
  };
  function update<T>(wallet: string, decide: (state: State | null, now: number) => Decision<T>) {
    return updateRecord<T>(store, key(wallet), (value, now) => decide(entry(value), now));
  }
  return {
    due: () => store.dueWallets(8),
    refundWallets: () => store.refundWallets?.(87) ?? Promise.resolve([]),
    async seed(checkpoint: Checkpoint) {
      return update(checkpoint.wallet, (state): Decision<boolean> => state ? { result: false } : {
        result: true, value: { checkpoint, publication: publicRefresh(checkpoint, emptyTotals, null, null),
          quarantined: false, active: null, history: [], wakeAt: null },
      });
    },
    public: async (wallet: string) => publicRefreshState(await read(wallet)),
    publicReport: async (wallet: string) => publicReportState(await read(wallet)),
    async publicEvidence(wallet: string) {
      const state = await read(wallet);
      return { forward: publicRefreshState(state), published: publicReportState(state) };
    },
    async request(wallet: string, requester: string, idempotency: string, reportOffer?: (id: string) => ReportTerms) {
      return update(wallet, (old, now): Decision<{ code: "ok"; job: PublicJob } | {
        code: "ineligible" | "busy";
      }> => {
        if (!old || !eligible(old)) return { result: { code: "ineligible" } };
        const state = expire(old, now);
        const prior = [state.active, ...state.history].find(job => job?.requester === requester &&
          job.idempotency === idempotency && Boolean(job.reportTerms) === Boolean(reportOffer) && now - job.createdAt < historyMs);
        if (prior) return { result: { code: "ok", job: view(prior) }, ...(state !== old && { value: state }) };
        if (state.active || state.history.filter(job => retain(job, now)).length >= maxHistory) {
          return { result: { code: "busy" }, ...(state !== old && { value: state }) };
        }
        const opening = state.checkpoint.header;
        const id = randomUUID();
        const reportTerms = reportOffer?.(id);
        if (reportTerms && (!/^[1-9]\d{0,13}$/.test(reportTerms.amount) ||
            !isAddress(reportTerms.recipient))) throw new Error("Invalid report payment terms.");
        const job: Job = { id, wallet, phase: "pinning", opening, target: null,
          verifiedThrough: opening.block, failure: null, payer: null, requester, idempotency,
          ...(reportTerms ? { reportTerms, candidatesProcessed: 0 } : { maxBlocks }),
          createdAt: now, expiresAt: now + quoteMs, attempts: 0, nextAt: now, lease: null, payment: null };
        return { result: { code: "ok", job: view(job) }, value: withJob(state, job, now) };
      });
    },
    async privateJob(wallet: string, id: string, requester: string, report = false) {
      return update(wallet, (old, now): Decision<PublicJob | null> => {
        if (!old) return { result: null };
        const state = expire(old, now);
        const job = [state.active, ...state.history.slice().reverse()].find(item =>
          (id === "latest" || item?.id === id) && item?.requester === requester && Boolean(item.reportTerms) === report);
        return { result: job ? view(job) : null, ...(state !== old && { value: state }) };
      });
    },
    async reservePayment(wallet: string, id: string, requester: string, intent?: PaymentIntent) {
      return update(wallet, (old, now): Decision<boolean> => {
        const job = old?.active;
        if (!old || !job || job.id !== id || job.requester !== requester ||
            (job.phase !== "quoted" && job.phase !== "paying") || job.expiresAt < now + 7_000) return { result: false };
        if (job.reportTerms && (!job.period || !intent || intent.amount !== job.reportTerms.amount ||
            intent.recipient !== job.reportTerms.recipient ||
            intent.reference.split(".")[1] !== id.replaceAll("-", ""))) return { result: false };
        if (job.phase === "paying") return { result: JSON.stringify(job.intent) === JSON.stringify(intent) };
        return { result: true, value: withJob(old, { ...job, intent, phase: "paying",
          nextAt: now + settlementPollMs, expiresAt: now + (intent ? settlementHoldMs : quoteMs) }, now),
          before: job.expiresAt - 6_000 };
      });
    },
    async authorize(wallet: string, id: string, requester: string, payer: string, payment: string, reference?: string) {
      return update(wallet, (state, now): Decision<boolean> => {
        if (!state) return { result: false };
        const existing = [state.active, ...state.history].find(job => job?.id === id && job.requester === requester);
        if (existing?.payment === payment && existing.payer === payer) return { result: true };
        const job = state.active;
        if (!job || job.id !== id || job.requester !== requester || job.phase !== "paying" ||
            !job.target || (job.intent ? job.intent.reference !== reference || job.intent.payer !== payer :
              reference !== undefined || job.expiresAt <= now)) return { result: false };
        if (job.intent && job.expiresAt <= now) return { result: true, value: withJob(state, {
          ...job, phase: "failed", payer, payment, failure: "settlement-delayed",
        }, now) };
        return { result: true, value: withJob(state, { ...job, phase: "queued", payer, payment, attempts: 0,
          lease: null, nextAt: now, expiresAt: now + jobMs }, now), before: job.expiresAt };
      });
    },
    async rejectPayment(wallet: string, id: string, requester: string) {
      return update(wallet, (state, now): Decision<void> => {
        const job = state?.active;
        if (!state || !job || job.id !== id || job.requester !== requester || job.phase !== "paying" ||
            job.intent?.mode === "cdp") {
          return { result: undefined };
        }
        return { result: undefined, value: withJob(state, { ...job, phase: "failed",
          failure: "payment-rejected" }, now) };
      });
    },
    async settlement(wallet: string, id?: string) {
      const state = await read(wallet);
      const job = state?.active;
      return job?.phase === "paying" && job.intent && (!id || id === job.id) ?
        { job: view(job), intent: job.intent, requester: job.requester } : null;
    },
    async claimSettlement(wallet: string) {
      return update(wallet, (state, now): Decision<boolean> => {
        const job = state?.active;
        if (!state || !job?.intent || job.phase !== "paying" || job.nextAt > now) return { result: false };
        return { result: true, value: withJob(state, { ...job, nextAt: now + settlementPollMs }, now) };
      });
    },
    async closeSettlement(wallet: string, id: string, reference: string) {
      return update(wallet, (state, now): Decision<boolean> => {
        const job = state?.active;
        if (!state || !job || job.id !== id || job.phase !== "paying" || job.intent?.reference !== reference) {
          return { result: false };
        }
        return { result: true, value: withJob(state, { ...job, phase: "failed", failure: "payment-unused" }, now) };
      });
    },
    async refunds(wallet: string, id?: string) {
      const state = await read(wallet);
      return (state?.history ?? []).filter(job => (!id || job.id === id) &&
        (id ? refundStatus(job) : needsRefund(job))).map(job => ({
          job: view(job), intent: job.intent!, payment: job.payment!, refundHash: job.refundHash ?? null,
        }));
    },
    async setRefund(wallet: string, id: string, hash: Hex, verified: boolean) {
      return update(wallet, (state, now): Decision<boolean> => {
        const job = state?.history.find(item => item.id === id);
        if (!state || !job || !refundStatus(job) || job.refundHash && job.refundHash !== hash ||
            verified && job.refundHash !== hash) return { result: false };
        if (job.refundedAt !== undefined) return { result: true };
        const history = state.history.map(item => item.id === id ?
          { ...item, refundHash: hash, ...(verified && { refundedAt: now }) } : item);
        return { result: true, value: { ...state, history, refundsOutstanding: history.filter(needsRefund).length } };
      });
    },
    async claim(wallet: string) {
      return update(wallet, (old, now): Decision<Claim | null> => {
        if (!old) return { result: null };
        const state = expire(old, now);
        const job = state.active;
        if (!job || state.wakeAt === null || state.wakeAt > now) {
          return { result: null, ...(state !== old && { value: state }) };
        }
        if (job.phase === "quoted" || job.phase === "paying") return { result: null };
        if (job.attempts >= maxAttempts) {
          return { result: null, value: withJob(state, { ...job, phase: "failed",
            failure: "attempt-limit", lease: null }, now) };
        }
        const action = job.phase === "pinning" ? "pin" : "execute";
        const token = randomUUID();
        const leased: Job = { ...job, phase: action === "pin" ? "pinning" : "running",
          attempts: job.attempts + 1, lease: { token, until: now + leaseMs } };
        return { result: { action, token, job: view(leased), checkpoint: state.checkpoint },
          value: withJob(state, leased, now), before: job.expiresAt };
      });
    },
    async finish(wallet: string, claim: Claim, result: Header | WorkerResult) {
      return update(wallet, (state, now): Decision<boolean> => {
        const job = state?.active;
        if (!state || !job || job.id !== claim.job.id || job.lease?.token !== claim.token ||
            job.lease.until <= now || job.expiresAt <= now || !sameHeader(state.checkpoint.header, job.opening)) return { result: false };
        let next: Job;
        let updated = state;
        if ("block" in result) {
          if (job.reportTerms || claim.action !== "pin" || result.block <= job.opening.block ||
              result.block > job.opening.block + (job.maxBlocks ?? span) ||
              !/^0x[0-9a-f]{64}$/.test(result.hash)) throw new Error("Invalid pinned target.");
          next = { ...job, target: result, phase: "quoted", expiresAt: now + quoteMs, failure: null };
        } else if (result.kind === "report-pin") {
          if (!job.reportTerms || claim.action !== "pin" || !validPeriod(result.period)) throw new Error("Invalid report period.");
          next = { ...job, period: result.period, target: result.period.target, phase: "quoted",
            expiresAt: now + quoteMs, failure: null };
        } else if (result.kind === "report-stage") {
          const period = job.period;
          const report = parseWalletAnalysis(result.report, wallet);
          if (!job.reportTerms || !period || !report || claim.action !== "execute" || !job.payment ||
              report.from_block !== period.opening.block + 1 || report.through_block !== period.target.block ||
              report.target_hash !== period.target.hash || report.start_timestamp !== period.cutoff ||
              report.target_timestamp !== period.targetTime ||
              report.coverage.candidates_processed < (job.candidatesProcessed ?? 0)) {
            throw new Error("Invalid report transition.");
          }
          const complete = fulfillsWalletReport(report);
          const advanced = report.coverage.candidates_processed > (job.candidatesProcessed ?? 0);
          const progressing = report.stage_status === "in_progress" && advanced;
          const terminal = !complete && !progressing && job.attempts >= maxAttempts;
          const prior = state.report?.public;
          if (!prior || report.through_block > prior.report.through_block ||
              report.through_block === prior.report.through_block && (complete || prior.status !== "fulfilled")) {
            updated = { ...state, report: { jobId: job.id, public: { report, source: period.source,
              status: complete ? "fulfilled" : "in_progress" } } };
          }
          next = { ...job, phase: complete ? "complete" : terminal ? "failed" : "queued",
            candidatesProcessed: report.coverage.candidates_processed, failure: complete || progressing ? null : "incomplete",
            attempts: progressing ? 0 : job.attempts, nextAt: now + (progressing ? 0 : delay) };
        } else if (result.kind === "complete") {
          const checkpoint = result.checkpoint;
          if (job.reportTerms || claim.action !== "execute" || !job.target || !job.payment || wallet !== checkpoint.wallet ||
              !sameHeader(job.target, checkpoint.header) || checkpoint.versions.catalog_sha256 !== state.checkpoint.versions.catalog_sha256 ||
              checkpoint.versions.classifier_sha256 !== state.checkpoint.versions.classifier_sha256) throw new Error("Invalid checkpoint transition.");
          const previous = state.publication;
          const publication = publicRefresh(checkpoint, addTotals(previous.totals, result.totals),
            previous.from ?? job.opening.block + 1, now);
          if (result.trades !== undefined) {
            if (!validRefreshTrades(result.trades, result.totals, job.opening.block, checkpoint.header.block)) {
              throw new Error("Invalid forward trade evidence.");
            }
            publication.recentTrades = [...(previous.recentTrades ?? []), ...result.trades]
              .sort((a, b) => b.block - a.block || a.hash.localeCompare(b.hash)).slice(0, 100);
          } else if (previous.recentTrades) {
            publication.recentTrades = previous.recentTrades;
          }
          updated = { ...state, checkpoint, publication };
          next = { ...job, phase: "complete", verifiedThrough: job.target.block, failure: null };
        } else if (result.kind === "progress") {
          if (job.reportTerms || claim.action !== "execute" || !job.payment || !job.target || !Number.isSafeInteger(result.through) ||
              result.through <= job.verifiedThrough || result.through >= job.target.block) {
            throw new Error("Invalid verified refresh progress.");
          }
          next = { ...job, phase: "queued", attempts: 0, verifiedThrough: result.through, failure: null, nextAt: now };
        } else {
          const terminal = result.kind === "failed" || job.attempts >= maxAttempts;
          if (result.reason === "canonical" && !job.reportTerms) updated = { ...state, quarantined: true };
          const target = job.target?.block ?? job.opening.block;
          const through = result.through >= job.opening.block && result.through < target ? result.through : job.opening.block;
          next = { ...job, phase: terminal ? "failed" : claim.action === "pin" ? "pinning" : "queued",
            verifiedThrough: Math.max(job.verifiedThrough, through), failure: result.reason, nextAt: now + delay };
        }
        return { result: true, value: withJob(updated, { ...next, lease: null }, now),
          before: Math.min(job.lease.until, job.expiresAt) };
      });
    },
  };
}

export type RefreshJobs = ReturnType<typeof createRefreshJobs>;
