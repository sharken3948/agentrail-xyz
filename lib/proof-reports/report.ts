import { createHash } from "node:crypto";
import { getAddress, isHash, type Address, type Hash } from "viem";
import { findB20Asset } from "../b20/assets";
import { settlement } from "../b20/venues";
import { isRecord, parseAgentClaim, profileChainId, type AgentProfile } from "../identity/profile";
import { parseAgentId } from "../identity/registry";
import { analyzeWalletPerformance, type PerformanceObservation, type PerformanceScope, type PerformanceWindow } from "../performance/analytics";
import { parseBaseAddress } from "../wallets/model";
import { parseAuditSelection } from "./audit-scope";

import { maxReportBytes, reportHashPattern } from "./contract";
export { maxReportBytes, proofReportApi, proofReportPath, reportHashPattern } from "./contract";

const maxObservations = 48;
const schema = "agentrail.proof-report";
const limits = [
  "This immutable snapshot records observations made for the stated scan or reviewed sample.",
  "Independent provider log completeness is unknown, including for fully traversed windows.",
  "Trade proofs cover supported isolated B20/USDC routes. Unclassified activity is excluded from verified turnover.",
  "Ownership is a local historical verification record. Claim text is self-described. Registry evidence is a separate observation.",
  "Autonomous AI execution is unverified. Realized PnL requires additional verified history.",
] as const;

type ReportIdentity = Pick<AgentProfile, "claim" | "ownership" | "registry">;

function canonical(value: unknown, depth: number, budget: { remaining: number }): string {
  if (depth > 16 || --budget.remaining < 0) throw new Error("JSON exceeds report limits.");
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string" && value.length <= 4096) return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value) && value.length <= 512) return "[" + Array.from(value, item => canonical(item, depth + 1, budget)).join(",") + "]";
  if (isRecord(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    const keys = Object.keys(value).sort();
    if (keys.length > 64 || keys.some(key => key.length > 128)) throw new Error("Invalid report fields.");
    return "{" + keys.map(key => JSON.stringify(key) + ":" + canonical(value[key], depth + 1, budget)).join(",") + "}";
  }
  throw new Error("Invalid JSON value.");
}

export function canonicalReportJson(value: unknown): string {
  const result = canonical(value, 0, { remaining: 12_000 });
  if (Buffer.byteLength(result, "utf8") > maxReportBytes) throw new Error("Report exceeds byte limit.");
  return result;
}

export function reportDigest(value: unknown) {
  return createHash("sha256").update(canonicalReportJson(value), "utf8").digest("hex");
}

const str = (value: bigint | null | undefined) => value?.toString() ?? null;
function encodeObservation(row: PerformanceObservation) {
  return {
    hash: row.hash, block: String(row.block), blockHash: row.blockHash, logIndex: row.logIndex, asset: row.asset,
    stockRaw: String(row.stockRaw), confirmed: row.confirmed, classification: row.classification, reason: row.reason,
    settlement: row.settlement ? { ...row.settlement, raw: String(row.settlement.raw) } : null,
    venue: row.venue ? { pool: getAddress(row.venue.pool), factory: getAddress(row.venue.factory) } : null,
    timestamp: str(row.timestamp), executionFee: str(row.executionFee), l1Fee: str(row.l1Fee),
  };
}
function encodeScope(scope: PerformanceScope) {
  if (scope.source === "audit") {
    const { selection } = scope;
    return { source: "audit" as const, ...(selection && { selection: {
      asset: selection.asset, from: String(selection.from), to: String(selection.to),
    } }) };
  }
  return {
    source: "live" as const, from: String(scope.from), to: String(scope.to), finalizedHead: str(scope.finalizedHead),
    windows: scope.windows.map(window => ({ ...window, from: String(window.from), to: String(window.to) })), stop: scope.stop,
  };
}

function content(wallet: Address, observations: readonly PerformanceObservation[], scope: PerformanceScope,
  generatedAt: string, identity: ReportIdentity | null) {
  const ordered = observations.map(row => ({ row, key: canonicalReportJson(encodeObservation(row)) }))
    .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0).map(entry => entry.row);
  const activity = analyzeWalletPerformance(wallet, ordered, scope);
  const { coverage, derived, verified } = activity;
  let latestObservedBlock: bigint | null = null;
  let latestObservedTimestamp: bigint | null = null;
  for (const row of ordered) {
    if (latestObservedBlock === null || row.block > latestObservedBlock) latestObservedBlock = row.block;
    if (row.timestamp !== null && (latestObservedTimestamp === null || row.timestamp > latestObservedTimestamp)) latestObservedTimestamp = row.timestamp;
  }
  return {
    schema, version: 1 as const, chainId: profileChainId, wallet,
    snapshot: { generatedAt, latestObservedBlock: str(latestObservedBlock), latestObservedTimestamp: str(latestObservedTimestamp) },
    identity,
    coverage: { scope: encodeScope(scope), providerCompleteness: "unknown", observedTransactions: coverage.observedTransactions,
      receiptConfirmed: coverage.receiptConfirmed, transferOnly: coverage.transferOnly, unclassified: coverage.unclassified,
      conflicts: coverage.conflicts, discardedLogs: coverage.discardedLogs, traversalComplete: coverage.traversed,
      requestedBlocks: str(coverage.requestedBlocks), fullyTraversedBlocks: str(coverage.fullyTraversedBlocks) },
    observations: ordered.map(encodeObservation),
    verifiedTrades: activity.trades.map(row => ({ hash: row.hash, logIndex: row.logIndex })),
    unclassified: activity.unresolved.map(row => ({ ...row, block: String(row.block) })),
    performance: {
      buys: verified.buys, sells: verified.sells, settlementToken: settlement,
      grossUsdcRaw: String(verified.grossUsdc), activeBlocks: derived.activeBlocks, activeDays: derived.activeDays,
      firstTradeBlock: str(derived.firstTradeBlock), lastTradeBlock: str(derived.lastTradeBlock),
      tradesPerActiveBlock: derived.tradesPerActiveBlock, tradesPerThousandBlocks: derived.tradesPerThousandBlocks,
      unclassifiedRatio: derived.unclassifiedRatio,
      assets: derived.assets.map(asset => ({ ...asset, buyUsdc: String(asset.buyUsdc),
        sellUsdc: String(asset.sellUsdc), grossUsdc: String(asset.grossUsdc) })),
      fees: {
        execution: { count: verified.executionFees.count, wei: str(verified.executionFees.wei) },
        l1: { count: verified.l1Fees.count, wei: str(verified.l1Fees.wei) },
      },
      realizedPnl: activity.unavailable.realizedPnl,
    },
    autonomousExecution: "unverified",
    limitations: limits,
  };
}

export function generateProofReport(input: {
  wallet: Address; observations: readonly PerformanceObservation[]; scope: PerformanceScope;
  generatedAt: string; identity?: ReportIdentity | null;
}) {
  const report = content(input.wallet, input.observations, input.scope, input.generatedAt, input.identity ?? null);
  return { contentHash: reportDigest(report), report };
}

export type ProofReport = ReturnType<typeof generateProofReport>;
const blockPattern = /^(?:0|[1-9][0-9]{0,13})$/;
const amountPattern = /^(?:0|[1-9][0-9]{0,77})$/;
const uint = (value: unknown, pattern = amountPattern) => typeof value === "string" && pattern.test(value) ? BigInt(value) : null;
const count = (value: unknown, max = 1_000_000_000): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
const date = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const hash = (value: unknown): value is Hash => typeof value === "string" && isHash(value);

function decodeObservation(value: unknown): PerformanceObservation | null {
  if (!isRecord(value) || !hash(value.hash) || value.blockHash !== null && !hash(value.blockHash) ||
      !count(value.logIndex) || typeof value.confirmed !== "boolean" ||
      typeof value.reason !== "string" || !value.reason.length || value.reason.length > 768 ||
      !isRecord(value.asset) || typeof value.asset.address !== "string") return null;
  const assetAddress = parseBaseAddress(value.asset.address);
  const asset = assetAddress ? findB20Asset(assetAddress) : undefined;
  if (!asset || asset.symbol !== value.asset.symbol) return null;
  const block = uint(value.block, blockPattern);
  const stockRaw = uint(value.stockRaw);
  const timestamp = uint(value.timestamp, blockPattern);
  const executionFee = uint(value.executionFee);
  const l1Fee = uint(value.l1Fee);
  if (block === null || stockRaw === null || value.timestamp !== null && timestamp === null ||
      value.executionFee !== null && executionFee === null || value.l1Fee !== null && l1Fee === null) return null;

  const classification = value.classification;
  if (classification !== "buy" && classification !== "sell" && classification !== "transfer" && classification !== "unclassified") return null;
  let quote: PerformanceObservation["settlement"] = null;
  let venue: PerformanceObservation["venue"];
  if (classification === "buy" || classification === "sell") {
    if (!value.confirmed || stockRaw <= BigInt(0) || !isRecord(value.settlement) || !isRecord(value.venue) ||
        !count(value.settlement.logIndex) || !count(value.settlement.swapLogIndex) ||
        new Set([value.logIndex, value.settlement.logIndex, value.settlement.swapLogIndex]).size !== 3) return null;
    const raw = uint(value.settlement.raw);
    const pool = parseBaseAddress(value.venue.pool);
    const factory = parseBaseAddress(value.venue.factory);
    if (raw === null || raw <= BigInt(0) || !pool || !factory) return null;
    quote = { raw, logIndex: value.settlement.logIndex, swapLogIndex: value.settlement.swapLogIndex };
    venue = { pool, factory };
  } else if (value.settlement !== null || value.venue !== null) return null;
  return { hash: value.hash, block, blockHash: value.blockHash, asset, logIndex: value.logIndex, confirmed: value.confirmed,
    classification, reason: value.reason, stockRaw, timestamp, executionFee, l1Fee, settlement: quote, ...(venue ? { venue } : {}) };
}

function decodeScope(value: unknown, observations: PerformanceObservation[]): PerformanceScope | null {
  if (!isRecord(value)) return null;
  if (value.source === "audit") {
    if (!observations.length) return null;
    if (value.selection === undefined) return { source: "audit" };
    if (!isRecord(value.selection) || !isRecord(value.selection.asset)) return null;
    const { asset, from, to } = value.selection;
    const selection = parseAuditSelection(asset.address, from, to);
    if (!selection || observations.some(row => row.asset.address !== selection.asset.address ||
        row.block < selection.from || row.block > selection.to)) return null;
    return { source: "audit", selection };
  }
  if (value.source !== "live" || !Array.isArray(value.windows) || !value.windows.length || value.windows.length > 4) return null;
  const from = uint(value.from, blockPattern);
  const to = uint(value.to, blockPattern);
  const finalizedHead = uint(value.finalizedHead, blockPattern);
  if (from === null || to === null || finalizedHead === null || from > to || to - from >= BigInt(2000) || finalizedHead < to) return null;
  const { stop } = value;
  if (stop !== null && stop !== "page-limit" && stop !== "deadline" && stop !== "upstream" &&
      stop !== "limited" && stop !== "dense" && stop !== "window-changed") return null;
  const windows: PerformanceWindow[] = [];
  let next = to;
  for (const row of value.windows) {
    if (!isRecord(row) || next < from || !count(row.matchingLogs, 2048) || !count(row.analyzedLogs, maxObservations) ||
        !count(row.discardedLogs, 2048) || row.analyzedLogs > row.matchingLogs || row.matchingLogs + row.discardedLogs > 2048 ||
        windows.some(window => window.analyzedLogs < window.matchingLogs)) return null;
    const lower = next - BigInt(499);
    const start = lower < from ? from : lower;
    if (row.from !== String(start) || row.to !== String(next)) return null;
    const rows = observations.filter(entry => entry.block >= start && entry.block <= next);
    if (rows.length !== row.analyzedLogs || rows.some(entry => entry.blockHash === null)) return null;
    windows.push({ from: start, to: next, matchingLogs: row.matchingLogs, analyzedLogs: row.analyzedLogs, discardedLogs: row.discardedLogs });
    next = start - BigInt(1);
  }
  if (windows.reduce((sum, window) => sum + window.analyzedLogs, 0) !== observations.length ||
      stop === null && (next >= from || windows.some(window => window.analyzedLogs < window.matchingLogs))) return null;
  return { source: "live", from, to, finalizedHead, windows, stop };
}

function decodeIdentity(value: unknown, wallet: Address, generatedAt: string): ReportIdentity | null | undefined {
  if (value === null) return null;
  if (!isRecord(value) || !isRecord(value.ownership) || !isRecord(value.registry)) return undefined;
  const { ownership, claim, registry } = value;
  let proof: ReportIdentity["ownership"];
  if (ownership.status === "verified") {
    const checked = ownership.evidence;
    if (!isRecord(checked) || !date(checked.verifiedAt) || checked.verifiedAt > generatedAt) return undefined;
    if (checked.method === "eip191" && checked.block === null) {
      proof = { status: "verified", evidence: { method: "eip191", block: null, verifiedAt: checked.verifiedAt } };
    } else if (checked.method === "erc1271" && typeof checked.block === "string" && blockPattern.test(checked.block)) {
      proof = { status: "verified", evidence: { method: "erc1271", block: checked.block, verifiedAt: checked.verifiedAt } };
    } else return undefined;
  } else if (ownership.status === "unverified" || ownership.status === "unavailable") proof = { status: ownership.status };
  else return undefined;

  let publicClaim: ReportIdentity["claim"] = null;
  if (claim !== null) {
    if (!isRecord(claim) || proof.status !== "verified" || !date(claim.claimedAt) || claim.claimedAt > proof.evidence.verifiedAt) return undefined;
    const normalized = parseAgentClaim({ name: claim.name, description: claim.description, agentId: claim.agentId });
    if (!normalized) return undefined;
    publicClaim = { ...normalized, claimedAt: claim.claimedAt };
  }

  let association: ReportIdentity["registry"];
  const status = registry.status;
  if (status === "not-requested" || status === "invalid") association = { status };
  else {
    const id = parseAgentId(registry.id);
    if (id === null) return undefined;
    if (status === "unavailable") association = { status, id: String(id) };
    else {
      if (typeof registry.block !== "string" || !blockPattern.test(registry.block)) return undefined;
      const base = { id: String(id), block: registry.block };
      if (status === "missing") association = { status, ...base };
      else {
        const owner = parseBaseAddress(registry.owner);
        const registered = parseBaseAddress(registry.registeredWallet);
        if (!owner) return undefined;
        if (status === "matched" || status === "mismatch") {
          if (!registered || (registered === wallet) !== (status === "matched")) return undefined;
        } else if ((status !== "wallet-unset" && status !== "wallet-unavailable") || registry.registeredWallet !== null) return undefined;
        association = { status, ...base, owner, registeredWallet: registered };
      }
    }
  }
  return { ownership: proof, claim: publicClaim, registry: association };
}

export function verifyProofReport(value: unknown, expectedHash?: string):
  { ok: true; envelope: ProofReport } | { ok: false; reason: "invalid-report" | "hash-mismatch" } {
  const invalid = { ok: false, reason: "invalid-report" } as const;
  try {
    if (!isRecord(value) || Object.keys(value).length !== 2 || typeof value.contentHash !== "string" ||
        !reportHashPattern.test(value.contentHash) || !isRecord(value.report)) return invalid;
    const encoded = canonicalReportJson(value.report);
    if (value.contentHash !== createHash("sha256").update(encoded, "utf8").digest("hex") ||
        expectedHash !== undefined && expectedHash !== value.contentHash) return { ok: false, reason: "hash-mismatch" };
    const raw = value.report;
    const wallet = parseBaseAddress(raw.wallet);
    if (raw.schema !== schema || raw.version !== 1 || raw.chainId !== profileChainId || !wallet ||
        !isRecord(raw.snapshot) || !date(raw.snapshot.generatedAt) || !isRecord(raw.coverage) ||
        !Array.isArray(raw.observations) || raw.observations.length > maxObservations) return invalid;
    const observations = raw.observations.map(decodeObservation).filter(row => row !== null);
    if (observations.length !== raw.observations.length) return invalid;
    const keys = new Set(observations.map(row => `${(row.blockHash ?? row.hash).toLowerCase()}:${row.logIndex}`));
    if (keys.size !== observations.length) return invalid;
    const scope = decodeScope(raw.coverage.scope, observations);
    const identity = decodeIdentity(raw.identity, wallet, raw.snapshot.generatedAt);
    if (!scope || identity === undefined) return invalid;
    const regenerated = content(wallet, observations, scope, raw.snapshot.generatedAt, identity);
    if (canonicalReportJson(regenerated) !== encoded) return invalid;
    return { ok: true, envelope: { contentHash: value.contentHash, report: regenerated } };
  } catch {
    return invalid;
  }
}
