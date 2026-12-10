import type { Address } from "viem";
import type { WalletPerformance } from "../performance/analytics";
import { parseAgentId, type IdentityResult } from "./registry";

export const agentProfilePath = "/agents/profile";
export const walletOwnershipPath = "/api/v1/wallet-ownership";
export const profileChainId = 8453;

export type AgentClaimInput = { name: string; description: string; agentId: string | null };
export type AgentClaim = AgentClaimInput & { claimedAt: string };
export type OwnershipEvidence = { method: "eip191"; block: null } | { method: "erc1271"; block: string };
export type WalletOwnership = OwnershipEvidence & { verifiedAt: string };
export type StoredProfile = {
  version: 1; chainId: typeof profileChainId; wallet: Address; origin: string; ownership: WalletOwnership; claim: AgentClaim | null;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const unsafeText = /[\p{C}\u2028\u2029]/u;

export function parseAgentClaim(value: unknown): AgentClaimInput | null {
  if (!isRecord(value) || Object.keys(value).some(key => !["name", "description", "agentId"].includes(key)) ||
      typeof value.name !== "string" || value.name.length > 64 || unsafeText.test(value.name) ||
      typeof value.description !== "string" || value.description.length > 320 || unsafeText.test(value.description)) return null;
  const name = value.name.trim();
  if (!name) return null;
  const id = value.agentId === null || value.agentId === undefined || value.agentId === "" ? null : parseAgentId(value.agentId);
  if (id === null && value.agentId !== null && value.agentId !== undefined && value.agentId !== "") return null;
  return { name, description: value.description.trim(), agentId: id?.toString() ?? null };
}

export type RegistryEvidence = { status: "not-requested" | "invalid" } |
  { status: "unavailable"; id: string } |
  { status: "missing"; id: string; block: string } |
  { status: "matched" | "mismatch" | "wallet-unset" | "wallet-unavailable";
    id: string; block: string; owner: Address; registeredWallet: Address | null };

export function assessRegistry(wallet: Address, result: IdentityResult | null): RegistryEvidence {
  if (!result) return { status: "not-requested" };
  if (result.status !== "found") return result;
  const registeredWallet = result.wallet.status === "present" ? result.wallet.value : null;
  const status = registeredWallet
    ? registeredWallet.toLowerCase() === wallet.toLowerCase() ? "matched" : "mismatch"
    : result.wallet.status === "unset" ? "wallet-unset" : "wallet-unavailable";
  return { status, id: result.id, block: result.block, owner: result.owner, registeredWallet };
}

export type ProfileTradingEvidence = { status: "not-requested" | "unavailable" } | {
  status: "observed";
  source: "audit" | "live";
  verifiedTrades: number;
  observedTransactions: number;
  receiptConfirmed: number;
  traversal: "sample" | "partial" | "complete";
  requestedBlocks: string | null;
  fullyTraversedBlocks: string | null;
  discardedLogs: number | null;
  independentCompleteness: "unknown";
  unclassified: number;
  unclassifiedRatio: number | null;
  activeBlocks: number;
  firstTradeBlock: string | null;
  lastTradeBlock: string | null;
  grossUsdcRaw: string;
};

export type AgentProfile = {
  version: 1;
  chainId: typeof profileChainId;
  wallet: Address;
  ownership: { status: "unverified" | "unavailable" } | { status: "verified"; evidence: WalletOwnership };
  claim: AgentClaim | null;
  registry: RegistryEvidence;
  activity: ProfileTradingEvidence;
  autonomousExecution: "unverified";
};

export function assembleAgentProfile(
  wallet: Address, stored: StoredProfile | null | "unavailable", registry: IdentityResult | null,
  performance: WalletPerformance | null | "unavailable",
): AgentProfile {
  const record = stored && stored !== "unavailable" && stored.wallet.toLowerCase() === wallet.toLowerCase() ? stored : null;
  const report = performance && performance !== "unavailable" && performance.wallet.toLowerCase() === wallet.toLowerCase()
    ? performance : null;
  const activity: ProfileTradingEvidence = report ? {
    status: "observed", source: report.scope.source, verifiedTrades: report.trades.length,
    observedTransactions: report.coverage.observedTransactions, receiptConfirmed: report.coverage.receiptConfirmed,
    traversal: report.scope.source === "audit" ? "sample" : report.coverage.traversed ? "complete" : "partial",
    requestedBlocks: report.coverage.requestedBlocks?.toString() ?? null,
    fullyTraversedBlocks: report.coverage.fullyTraversedBlocks?.toString() ?? null,
    discardedLogs: report.coverage.discardedLogs,
    independentCompleteness: "unknown",
    unclassified: report.coverage.unclassified, unclassifiedRatio: report.derived.unclassifiedRatio,
    activeBlocks: report.derived.activeBlocks, firstTradeBlock: report.derived.firstTradeBlock?.toString() ?? null,
    lastTradeBlock: report.derived.lastTradeBlock?.toString() ?? null, grossUsdcRaw: report.verified.grossUsdc.toString(),
  } : { status: performance === "unavailable" ? "unavailable" : "not-requested" };

  return {
    version: 1, chainId: profileChainId, wallet,
    claim: record?.claim ?? null, activity, registry: assessRegistry(wallet, registry),
    ownership: record ? { status: "verified", evidence: record.ownership } :
      { status: stored === "unavailable" ? "unavailable" : "unverified" },
    autonomousExecution: "unverified",
  };
}
