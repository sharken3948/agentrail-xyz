// Web-only product guidance: pure helpers shared by the pages, the copy API route and tests.
// The copy worker never imports this file.
import { formatUnits } from "viem";
import { grantExecutionFee, pilotPerOrder, pilotTurnover } from "./account-model";

// The only trader that can be copied today: NVDAc-only policy, live finalized monitor kept current.
export const demoAgent = { wallet: "0x76c845aa82a99ec2d7799645b13963ddfcd43940", agentId: "1233431" } as const;
export const demoAgentLabel = "Demo agent operated by Agentrail";
export const isDemoAgent = (wallet?: string | null) => wallet?.toLowerCase() === demoAgent.wallet;
export const copyableTrader = isDemoAgent;
export const historicalOnlyNotice = `Historical data only. Copying is available for NVDAc agents such as #${demoAgent.agentId}.`;

// Earlier controlled pilot on Base Mainnet: the worker copied a source BUY and a source SELL automatically.
export const provenCopyReceipts = [
  { side: "BUY", date: "2026-12-03", detail: "0.01 USDC → 0.00006669 NVDAc",
    hash: "0xd7cb5868f2f687b0a94304954bc5ae3cc4f695eb8a69b41297a4026e8f4e135f" },
  { side: "SELL", date: "2026-12-04", detail: "0.00003467 NVDAc → 0.005 USDC",
    hash: "0x31f24a97115e1bd90b8dee183ff86cf79a7b3bb4e202afe6db8567dd28cb9707" },
] as const;

// A grant can never move more than 2 USDC in total, so a larger allocation would only lock up funds.
export const maxPilotAllocationRaw = pilotTurnover;
export const allocationOverPilotMessage = "During the pilot the allocation can be at most 2 USDC, the most a grant can trade.";
export const allocationWithinPilot = (allocationRaw: string | bigint) => BigInt(allocationRaw) <= maxPilotAllocationRaw;

const min = (a: bigint, b: bigint) => a < b ? a : b;

// The user's own USDC amounts at full precision (up to 6 decimals, trailing zeros trimmed): 0.075 stays 0.075.
export const exactUsdc = (raw: string | bigint) => formatUnits(BigInt(raw), 6);
const usdcText = (raw: bigint) => formatUnits(raw, 6);

// The grant form defaults: the saved per-trade cap and allocation, within the pilot caps.
export function grantDefaults(allocationRaw: string, tradeLimitRaw: string) {
  const total = min(BigInt(allocationRaw), pilotTurnover);
  const perOrder = min(min(BigInt(tradeLimitRaw), total), pilotPerOrder);
  return { perOrder: usdcText(perOrder), total: usdcText(total) };
}

// USDC the Smart Wallet needs before a new grant: the allocation plus the prepaid execution fee.
export function grantFundingNeed(allocationRaw: string, tradeLimitRaw?: string) {
  const allocation = BigInt(allocationRaw);
  if (allocation <= BigInt(0)) return { feeRaw: BigInt(0), neededRaw: BigInt(0) };
  const limit = tradeLimitRaw ? min(BigInt(tradeLimitRaw), allocation) : allocation;
  const feeRaw = grantExecutionFee(limit, allocation);
  return { feeRaw, neededRaw: allocation + feeRaw };
}

export function lastSourceTradeAt(trades: readonly { timestamp: number }[] | undefined) {
  const latest = trades?.reduce((max, trade) => Math.max(max, trade.timestamp), 0) ?? 0;
  return latest > 0 ? latest * 1000 : null;
}

export type CopyStep = { key: "save" | "fund" | "authorize" | "finalize" | "start"; label: string; state: "done" | "current" | "todo"; detail?: string };
type StepInput = {
  strategy?: { allocationRaw: string; tradeLimitRaw: string } | null;
  balanceRaw?: string | null;
  grantState?: string;
  grantPending: boolean;
  running: boolean;
  // From the server's AGENTRAIL_FINALITY_LEVEL. Missing means finalized.
  finalityLevel?: "finalized" | "latest";
};

// Wait texts that follow AGENTRAIL_FINALITY_LEVEL. Latest mode never mentions 15 minutes.
export const waitTexts = (level: "finalized" | "latest" = "finalized") => level === "latest" ? {
  step: "Confirming on Base, a few seconds", detail: "Grant transaction confirming, a few seconds.",
  start: "Wait for the grant transaction to confirm.", pending: "Pending confirmation", order: "Awaiting confirmation",
  transfer: "A previous transfer of this type is awaiting confirmation.",
  grant: "Copy grant", stopped: "New orders stopped. Previously submitted transactions may still complete.",
  registration: "Registration verified. Check again after the first B20 trade confirms.",
  invalidRegistration: "Use the Base block that registered this ERC-8004 agent within the monitoring range.",
} : {
  step: "Finalizing, about 15 minutes", detail: "Grant finalizing, about 15 minutes.",
  start: "Wait for the grant to finalize, about 15 minutes.", pending: "Pending Base finality", order: "Awaiting finality",
  transfer: "A previous transfer of this type is awaiting Base finality.",
  grant: "Finalized copy grant", stopped: "New orders stopped. Previously submitted transactions can still finalize.",
  registration: "Registration verified. Check again after the first B20 trade finalizes.",
  invalidRegistration: "Use the finalized Base block that registered this ERC-8004 agent within the monitoring range.",
};

// Save → Fund → Authorize → Finalizing → Start. The first unfinished step is the current one.
export function copySteps({ strategy, balanceRaw, grantState, grantPending, running, finalityLevel }: StepInput): CopyStep[] {
  const wait = waitTexts(finalityLevel);
  const granted = grantState === "confirmed";
  const { neededRaw } = strategy ? grantFundingNeed(strategy.allocationRaw, strategy.tradeLimitRaw) : { neededRaw: BigInt(0) };
  // Once the grant batch is sent, its fee has left the wallet and only the allocation must remain.
  const fundTarget = strategy ? (granted || grantPending ? BigInt(strategy.allocationRaw) : neededRaw) : BigInt(0);
  const funded = Boolean(strategy && balanceRaw != null && BigInt(balanceRaw) >= fundTarget);
  const done = {
    save: Boolean(strategy),
    fund: running || funded,
    authorize: running || granted || grantPending,
    // A still-pending grant receipt keeps Start closed: the server requires the settled, paid grant receipt too.
    finalize: running || (granted && !grantPending),
    start: running,
  };
  const steps: Omit<CopyStep, "state">[] = [
    { key: "save", label: "Save your strategy" },
    { key: "fund", label: strategy ? `Fund at least ${usdcText(fundTarget)} USDC` : "Fund your trading account",
      detail: strategy && !granted && !grantPending ? "Allocation plus the prepaid execution fee." : undefined },
    { key: "authorize", label: grantState === "expired" ? "Renew grant" : "Authorize NVDAc copying" },
    { key: "finalize", label: wait.step, detail: grantPending ? wait.detail : undefined },
    { key: "start", label: "Start NVDAc copying" },
  ];
  const current = steps.findIndex(step => !done[step.key]);
  return steps.map((step, index) => ({ ...step, state: done[step.key] ? "done" : index === current ? "current" : "todo" }));
}

// Why Start is not available yet, or null when every step before Start is done.
export function startBlockedReason(steps: CopyStep[] | null, finalityLevel?: "finalized" | "latest") {
  if (!steps) return "Checking your account…";
  const open = steps.find(step => step.key !== "start" && step.state !== "done");
  if (!open) return null;
  if (open.key === "save") return "Save your strategy first.";
  if (open.key === "fund") return open.label + " first.";
  if (open.key === "authorize") return open.label === "Renew grant" ? "Renew the expired grant first." : "Authorize NVDAc copying first.";
  return waitTexts(finalityLevel).start;
}
