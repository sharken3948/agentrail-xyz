// Web-only product guidance: pure helpers shared by the pages, the copy API route and tests.
// The copy worker never imports this file.
import { formatUnits } from "viem";
import { grantExecutionFee, pilotPerOrder, pilotTurnover } from "./account-model";

// The only trader that can be copied today: NVDAc-only policy, live finalized monitor kept current.
export const demoAgent = { wallet: "0x76c845aa82a99ec2d7799645b13963ddfcd43940", agentId: "1233431" } as const;
export const demoAgentLabel = "Demo agent operated by Agentrail";
export const isDemoAgent = (wallet?: string | null) => wallet?.toLowerCase() === demoAgent.wallet;
export const demoAgentNotice = "Agentrail operates this agent. Its demo trades happen in announced windows.";

// One rule for UI and server: any Explore trader (or a monitored ERC-8004 wallet) can be copied, NVDAc trades only.
export const copyScopeNotice = "Copies happen only for NVDAc trades on an accepted Aerodrome Slipstream pool during your grant. " +
  "Copy size scales with the trader's portfolio share, so copies can be very small. " +
  "If the agent does not trade, nothing happens and you can withdraw your funds.";
export const betaLimits = [
  "Beta on Base Mainnet.",
  "At most 2 USDC per grant, including the prepaid execution fee.",
  "Up to 1 USDC per order.",
  "The prepaid execution fee is not refunded if no trade happens.",
  "Not investment advice.",
  "Not available in the US.",
] as const;
export const capacityFullNotice = "All copy slots are in use. Try again when a grant expires.";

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

// The prepaid execution fee in words, for the chosen limits. Equal limits give the lowest fee.
export function prepaidFeeText(allocationRaw: string, tradeLimitRaw: string) {
  const { feeRaw } = grantFundingNeed(allocationRaw, tradeLimitRaw);
  if (feeRaw <= BigInt(0)) return null;
  return `Prepaid execution fee for these limits: ${usdcText(feeRaw)} USDC, paid when you authorize and not refunded if no trade happens.`;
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

export type CopyStep = { key: "save" | "create" | "fund" | "authorize" | "finalize" | "start"; label: string; state: "done" | "current" | "todo"; detail?: string };
// Smart Wallet state from the account summary. "unknown" (or missing) never blocks a step.
export type StepAccountState = "missing" | "setup-required" | "ready" | "unknown";
export function stepAccountState(summary: { account: unknown; snapshot?: { state: string } | null }): StepAccountState {
  if (!summary.account) return "missing";
  const state = summary.snapshot?.state;
  if (state === "setup-required") return "setup-required";
  return state === "owner-only" || state === "additional-owners" ? "ready" : "unknown";
}
type StepInput = {
  strategy?: { allocationRaw: string; tradeLimitRaw: string } | null;
  balanceRaw?: string | null;
  grantState?: string;
  grantPending: boolean;
  running: boolean;
  account?: StepAccountState;
  // From the server's AGENTRAIL_FINALITY_LEVEL. Missing means finalized.
  finalityLevel?: "finalized" | "latest";
};

// Wait texts that follow AGENTRAIL_FINALITY_LEVEL. Latest mode never mentions 15 minutes.
export const waitTexts = (level: "finalized" | "latest" = "finalized") => level === "latest" ? {
  step: "Confirming on Base, a few seconds", detail: "Grant transaction confirming, a few seconds.", stepDone: "Grant confirmed onchain",
  start: "Wait for the grant transaction to confirm.", pending: "Pending confirmation", order: "Awaiting confirmation",
  transfer: "A previous transfer of this type is awaiting confirmation.",
  grant: "Copy grant", stopped: "New orders stopped. Previously submitted transactions may still complete.",
  registration: "Registration verified. Check again after the first B20 trade confirms.",
  invalidRegistration: "Use the Base block that registered this ERC-8004 agent within the monitoring range.",
} : {
  step: "Finalizing, about 15 minutes", detail: "Grant finalizing, about 15 minutes.", stepDone: "Grant finalized onchain",
  start: "Wait for the grant to finalize, about 15 minutes.", pending: "Pending Base finality", order: "Awaiting finality",
  transfer: "A previous transfer of this type is awaiting Base finality.",
  grant: "Finalized copy grant", stopped: "New orders stopped. Previously submitted transactions can still finalize.",
  registration: "Registration verified. Check again after the first B20 trade finalizes.",
  invalidRegistration: "Use the finalized Base block that registered this ERC-8004 agent within the monitoring range.",
};

// Save → Create Smart Wallet → Fund → Authorize → Finalizing → Start. The first unfinished step is the current one.
export function copySteps({ strategy, balanceRaw, grantState, grantPending, running, finalityLevel, account }: StepInput): CopyStep[] {
  const wait = waitTexts(finalityLevel);
  const granted = grantState === "confirmed";
  const { neededRaw } = strategy ? grantFundingNeed(strategy.allocationRaw, strategy.tradeLimitRaw) : { neededRaw: BigInt(0) };
  // Once the grant batch is sent, its fee has left the wallet and only the allocation must remain.
  const fundTarget = strategy ? (granted || grantPending ? BigInt(strategy.allocationRaw) : neededRaw) : BigInt(0);
  const funded = Boolean(strategy && balanceRaw != null && BigInt(balanceRaw) >= fundTarget);
  const done = {
    save: Boolean(strategy),
    create: running || (account !== "missing" && account !== "setup-required"),
    fund: running || funded,
    authorize: running || granted || grantPending,
    // A still-pending grant receipt keeps Start closed: the server requires the settled, paid grant receipt too.
    finalize: running || (granted && !grantPending),
    start: running,
  };
  const steps: Omit<CopyStep, "state">[] = [
    { key: "save", label: "Save your strategy" },
    { key: "create", label: "Create your Smart Wallet", detail: "One Base transaction from your wallet sets up your own Coinbase Smart Wallet." },
    { key: "fund", label: strategy ? `Fund at least ${usdcText(fundTarget)} USDC` : "Fund your trading account",
      detail: fundDetail(strategy ? fundTarget : null, balanceRaw, strategy && !granted && !grantPending) },
    { key: "authorize", label: grantState === "expired" ? "Renew grant" : "Authorize NVDAc copying" },
    { key: "finalize", label: wait.step, detail: grantPending ? wait.detail : undefined },
    { key: "start", label: "Start NVDAc copying" },
  ];
  const current = steps.findIndex(step => !done[step.key]);
  // A finished wait step reads as done, not as still confirming.
  return steps.map((step, index) => ({ ...step, ...(step.key === "finalize" && done.finalize && { label: wait.stepDone, detail: undefined }),
    state: done[step.key] ? "done" : index === current ? "current" : "todo" }));
}

// Have, needed and add amounts for the Fund step, from the balance the steps already read.
function fundDetail(neededRaw: bigint | null, balanceRaw: string | null | undefined, includesFee: boolean | null | undefined) {
  if (neededRaw === null) return undefined;
  const fee = includesFee ? " Needed covers the allocation plus the prepaid execution fee." : "";
  if (balanceRaw == null) return includesFee ? "Allocation plus the prepaid execution fee." : undefined;
  const have = BigInt(balanceRaw);
  const add = neededRaw > have ? neededRaw - have : BigInt(0);
  return `You have ${usdcText(have)} USDC. Needed ${usdcText(neededRaw)} USDC. Add ${usdcText(add)} USDC.${fee}`;
}

// Why Start is not available yet, or null when every step before Start is done.
export function startBlockedReason(steps: CopyStep[] | null, finalityLevel?: "finalized" | "latest") {
  if (!steps) return "Checking your account…";
  const open = steps.find(step => step.key !== "start" && step.state !== "done");
  if (!open) return null;
  if (open.key === "save") return "Save your strategy first.";
  if (open.key === "create") return "Create your Smart Wallet first.";
  if (open.key === "fund") return open.label + " first.";
  if (open.key === "authorize") return open.label === "Renew grant" ? "Renew the expired grant first." : "Authorize NVDAc copying first.";
  return waitTexts(finalityLevel).start;
}

// Deep links from the Next step card: /copy/account?next=setup|fund|grant opens that control. Anything else is ignored.
export type NextStepTarget = "setup" | "fund" | "grant";
export function nextStepTarget(search: string): NextStepTarget | null {
  const next = new URLSearchParams(search).get("next");
  return next === "setup" || next === "fund" || next === "grant" ? next : null;
}

// The saved strategy limits, shown next to Authorize so the owner sees what the grant form starts from.
export function savedLimitsText(allocationRaw?: string, tradeLimitRaw?: string) {
  if (!allocationRaw || !tradeLimitRaw) return null;
  return `Saved strategy: ${exactUsdc(allocationRaw)} USDC allocation, ${exactUsdc(tradeLimitRaw)} USDC per trade.`;
}

// Why Start cannot run for the saved trader, from the trader's monitor status the strategy read already carries.
// Null means Agentrail has no checked activity for this trader yet, which the server requires before Start.
export type SourceStatus = "checked" | "catching-up" | "identity-changed" | "gap" | null;
export function sourceBlockText(status: SourceStatus | undefined) {
  if (status === undefined || status === "checked") return null;
  if (status === "catching-up") return "Agentrail is still reading this trader's recent trades. Start opens when that check is done. Try again in a few minutes.";
  if (status === "identity-changed") return "This trader's registered agent wallet changed, so Agentrail cannot follow it. Choose another trader in section 1.";
  if (status === "gap") return "Agentrail lost track of part of this trader's history, so it cannot follow it safely. Choose another trader in section 1.";
  return "Agentrail has not checked this trader yet. Start opens when the trader check in section 1 says Ready.";
}

// A plain answer under the Start button for each Start failure. No raw server text, addresses or links.
export function startErrorText(status: number, code?: string) {
  switch (code) {
    case "source-unchecked": return sourceBlockText(null)!;
    case "worker-capacity-full": return capacityFullNotice + " Nothing was started.";
    case "worker-unavailable": return "The copy worker is not available right now. Nothing was started. Try again in a few minutes.";
    case "strategy-changed": return "Your saved strategy changed, for example in another tab. Reload the page and press Start again.";
    case "fund-or-grant-pending": return "Your Smart Wallet holds less than your saved allocation, or the grant is still confirming. Fund the allocation in section 2, wait for the grant to confirm, then press Start again.";
    case "grant-unpaid": return "No confirmed copy grant with its execution fee was found for these limits. Authorize NVDAc copying in section 3, wait for it to confirm, then press Start again.";
    case "start-conflict": return "Copying is already starting, or the last free slot was just taken. Reload the page to see the current state.";
  }
  if (status === 451) return "Trading is not available in the US. Nothing was started.";
  if (status === 429) return "Too many requests right now. Wait a moment, then press Start again.";
  if (status === 401) return "Your wallet session expired. Sign in again, then press Start.";
  return "Start did not complete and nothing was started. Try again in a moment.";
}

// The live status line once copying runs, with the grant expiry in UTC.
export function liveWatchText(running: boolean, trader: string, expiresAt: number) {
  const until = new Date(expiresAt).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  return `${running ? "Copy worker running." : "Copy worker starting."} Watching trader ${trader} for NVDAc trades until ${until}. Copies happen only for NVDAc trades on an accepted Aerodrome pool.`;
}

// The trader check before Start (section 1). Codes come from the prepare route; "checking" is the request in flight.
export type PrepareState = "checking" | "ready" | "no-nvda-trades" | "not-listed" | "too-dense" | "incomplete" | "identity-changed"
  | "gap" | "busy" | "unavailable" | "check-in-progress" | "daily-limit" | "failed";
export const prepareReadyNote = "Ready means Agentrail can watch this trader. A copy happens only if the trader trades NVDAc on an accepted Aerodrome pool during your grant.";
const utcTime = (time: number) => new Date(time).toISOString().slice(11, 16) + " UTC";
// Traders that can never be followed as they are: the user should pick another one.
export const prepareBlocksTrader = (state: PrepareState) =>
  ["no-nvda-trades", "not-listed", "too-dense", "identity-changed", "gap"].includes(state);
export function prepareText(state: PrepareState, retryAt?: number) {
  const later = retryAt ? ` You can check again after ${utcTime(retryAt)}.` : "";
  switch (state) {
    case "checking": return "Checking this trader's recent NVDAc activity…";
    case "ready": return "Ready. " + prepareReadyNote;
    case "no-nvda-trades": return "This trader has no NVDAc trades on record, so a copy is very unlikely and the prepaid fee would likely be lost. Choose another trader.";
    case "not-listed": return "Only traders listed in Explore Traders can be checked here. Choose a trader from Explore Traders.";
    case "too-dense": return "This trader's wallet is too busy to monitor safely. Choose another trader.";
    case "incomplete": return "Base did not return complete records for this trader's recent activity, so Agentrail cannot follow it yet." + (later || " Try again later.") + " Or choose another trader.";
    case "identity-changed": return "This trader's registered agent wallet changed, so Agentrail cannot follow it. Choose another trader.";
    case "gap": return "Agentrail lost track of part of this trader's history, so it cannot follow it safely. Choose another trader.";
    case "busy": return "The copy worker is busy with another check right now. Nothing was started." + (later || " Try again in a few minutes.");
    case "unavailable": return "Base could not be read for this check right now. Nothing was started." + (later || " Try again in a few minutes.");
    case "check-in-progress": return "This trader is already being checked. The result shows here in a moment." + later;
    case "daily-limit": return "Agentrail reached today's limit for new trader checks. Try again after 00:00 UTC, or choose a trader that is already Ready, for example the demo agent.";
    case "failed": return "The trader check did not complete. Nothing was started." + (later || " Try again in a few minutes.");
  }
}

// Traders with no NVDAc trades on record are not offered for copying; their pages say so.
export const notCopyableNotice = "No NVDAc trades on record, copying not available.";

// The grant review form on /copy: a plain reason under "Review unsigned request" before or after the click.
export const walletNotConnectedText = "Wallet not connected. Connect your owner wallet on Base, then try again.";
export type GrantFormInput = { perOrderRaw: bigint | null; totalRaw: bigint | null; allocationRaw?: string; tradeLimitRaw?: string;
  balanceRaw?: string; walletConnected: boolean };
// USDC the Smart Wallet needs for these form limits: the saved allocation plus the prepaid fee of these limits.
export function grantFormNeed({ perOrderRaw, totalRaw, allocationRaw }: Pick<GrantFormInput, "perOrderRaw" | "totalRaw" | "allocationRaw">) {
  if (!allocationRaw || !perOrderRaw || !totalRaw || totalRaw < perOrderRaw) return null;
  const allocation = BigInt(allocationRaw);
  const feeRaw = grantExecutionFee(perOrderRaw, totalRaw);
  return { allocationRaw: allocation, feeRaw, neededRaw: allocation + feeRaw };
}
export function grantNeedText(input: Pick<GrantFormInput, "perOrderRaw" | "totalRaw" | "allocationRaw" | "balanceRaw">) {
  const need = grantFormNeed(input);
  if (!need) return null;
  return `Your Smart Wallet needs ${usdcText(need.neededRaw)} USDC for this grant: ${usdcText(need.allocationRaw)} allocation plus ${usdcText(need.feeRaw)} prepaid fee.` +
    (input.balanceRaw === undefined ? "" : ` It holds ${usdcText(BigInt(input.balanceRaw))} USDC.`);
}
export function grantFormBlock(input: GrantFormInput): string | null {
  const { perOrderRaw, totalRaw, allocationRaw, tradeLimitRaw, balanceRaw } = input;
  if (!input.walletConnected) return walletNotConnectedText;
  if (!allocationRaw || !tradeLimitRaw) return "Save your trader and limits in section 1 first.";
  if (!perOrderRaw || !totalRaw) return "Enter positive USDC limits with at most six decimals.";
  if (totalRaw < perOrderRaw) return "The cumulative limit must be at least the per-order limit.";
  const maxPerOrder = min(min(BigInt(tradeLimitRaw), BigInt(allocationRaw)), pilotPerOrder);
  const maxTotal = min(BigInt(allocationRaw), pilotTurnover);
  if (perOrderRaw > maxPerOrder || totalRaw > maxTotal) {
    return `Limits must match your saved strategy: up to ${usdcText(maxPerOrder)} USDC per order and ${usdcText(maxTotal)} USDC total.`;
  }
  const need = grantFormNeed(input);
  if (need && totalRaw + need.feeRaw > pilotTurnover) return "The cumulative limit plus the prepaid fee must stay within 2 USDC. Lower the cumulative limit.";
  if (need && balanceRaw !== undefined && BigInt(balanceRaw) < need.neededRaw) {
    return `Add ${usdcText(need.neededRaw - BigInt(balanceRaw))} USDC to your Smart Wallet first.`;
  }
  return null;
}
// A failed review click, in plain words. Raw server or wallet text is never shown here.
export function grantErrorText(message: string) {
  if (/wallet or network changed|Reconnect the owner wallet|connected wallet/i.test(message) && !/did not match/i.test(message)) return walletNotConnectedText;
  if (/did not match the connected wallet/i.test(message)) return "The request did not match your wallet and limits. Reload the page, then try again.";
  if (/Stop monitoring/i.test(message)) return "Your saved strategy is still set to copy. Reload the page, then try again.";
  if (/available verified worker/i.test(message)) return "The copy worker is not available right now. Try again in a few minutes.";
  if (/Fund the Smart Wallet/i.test(message)) return "Add USDC to your Smart Wallet first: it needs your allocation plus the prepaid fee.";
  if (/within the saved strategy/i.test(message)) return "Limits must match your saved strategy and stay within 1 USDC per order and 2 USDC total.";
  if (/plus the execution fee must stay within/i.test(message)) return "The cumulative limit plus the prepaid fee must stay within 2 USDC. Lower the cumulative limit.";
  if (/not available in the US/i.test(message)) return "Trading is not available in the US.";
  if (/trading account record|Set up your trading account/i.test(message)) return "Create your Smart Wallet in section 2 first.";
  if (/grant duration/i.test(message)) return "Choose a grant duration.";
  if (/session|sign in/i.test(message)) return "Your session ended. Sign in again, then try again.";
  return "Agentrail could not prepare this request. Try again in a minute.";
}
