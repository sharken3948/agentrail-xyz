import "server-only";

import { erc20Abi, isHash, type Address } from "viem";
import { copyReleaseAsset } from "@/lib/b20/copy-release";
import { transferEvent } from "@/lib/b20/evidence";
import { aerodromeSlipstream, settlement } from "@/lib/b20/venues";
import type { createBaseRpc } from "@/lib/base/rpc";
import { copySlippageBps, type CopyQuote } from "@/lib/performance/copy-plan";
import { maxObservedPriceMoveBps, quoteLifetimeSeconds } from "@/lib/performance/copyability";
import { parseBaseAddress } from "@/lib/wallets/model";
import type { CopyDecision, StrategyRecord } from "./model";
import type { Monitor, SourceTrade } from "./monitor";
import { compareSignals, type createStrategies } from "./strategies";
import { CopyCheckError, sourceSignalTimeCheck, type CopyCheck } from "./checks";
import { finalityLevel, settledTag } from "./finality";

type Rpc = ReturnType<typeof createBaseRpc>;
type MarketQuote = (token: Address, amount: bigint, sell: boolean) =>
  Promise<{ quote: CopyQuote } | { code: string; error: string } | null>;
const zero = BigInt(0);
const bps = BigInt(10_000);
const min = (...values: bigint[]) => values.reduce((a, b) => a < b ? a : b);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function nextSignal(record: StrategyRecord, source: Monitor | null) {
  const { strategy, decisions } = record;
  if (strategy.status !== "monitoring" || source?.status !== "checked") return null;
  const last = decisions?.[0];
  return source.trades.filter(trade => trade.timestamp * 1000 > strategy.updatedAt &&
    (last?.revision !== strategy.revision || compareSignals(trade, last) > 0)).sort(compareSignals)[0] ?? null;
}

export function sizeCopy(trade: Pick<SourceTrade, "side" | "usdcRaw" | "assetRaw">, opening: bigint,
  cash: bigint, holding: bigint, allocation: bigint, limit: bigint) {
  const notional = BigInt(trade.usdcRaw), units = BigInt(trade.assetRaw);
  const sold = trade.side === "SELL";
  const sourceDebit = sold ? units : notional;
  if (opening <= zero || sourceDebit <= zero || sourceDebit > opening || notional <= zero || units <= zero) return null;
  const capacity = sold ? holding : min(cash, allocation);
  const proportion = capacity * sourceDebit / opening;
  // Leave room for price movement after the leader's SELL as well as the follower's quote slippage.
  const sellBuffer = BigInt(copySlippageBps * 2);
  const target = sold ? proportion * notional * (bps - sellBuffer) / (units * bps) : proportion;
  const amount = min(target, limit, allocation);
  return amount > zero ? { amount, tokenCap: sold ? proportion : null } : null;
}

// The block opening balance is valid only if the source transaction is the sole input-token
// movement in that block and its exact debit reconciles with the canonical closing balance.
async function proveSourceOpening(rpc: Rpc, source: Address, input: Address, trade: SourceTrade) {
  const height = BigInt(trade.block);
  const [block, before, finalized] = await Promise.all([
    rpc.getBlock({ blockNumber: height }), rpc.getBlock({ blockNumber: height - BigInt(1) }),
    rpc.getBlock({ blockTag: settledTag() }),
  ]);
  if (!block.hash || !before.hash || before.hash !== block.parentHash || Number(block.timestamp) !== trade.timestamp) return null;
  // A lagging RPC may report an older finalized head after the monitor has selected the trade.
  if (finalized.number === null || finalized.number < height) return "awaiting-finality" as const;
  const filter = { address: input, event: transferEvent, blockHash: block.hash, strict: true } as const;
  const balance = (blockHash: typeof block.hash & string) => rpc.readContract({ address: input, abi: erc20Abi,
    functionName: "balanceOf", args: [source], blockHash, requireCanonical: true });
  const [opening, closing, debits, credits] = await Promise.all([
    balance(before.hash), balance(block.hash),
    rpc.getLogs({ ...filter, args: { from: source } }), rpc.getLogs({ ...filter, args: { to: source } }),
  ]);
  const movements = [...debits, ...credits];
  if (!movements.length || movements.length > 24 || movements.some(log =>
    log.removed || log.blockHash !== block.hash || log.transactionHash !== trade.hash ||
    log.logIndex === null || !same(log.address, input))) return null;
  const amount = trade.side === "BUY" ? BigInt(trade.usdcRaw) : BigInt(trade.assetRaw);
  const unique = new Map(movements.map(log => [log.logIndex, log]));
  let debit = zero;
  for (const { args } of unique.values()) {
    if (same(args.from, source)) debit += args.value;
    if (same(args.to, source)) debit -= args.value;
  }
  return debit === amount && opening >= amount && opening - closing === amount ? opening : null;
}

export async function sourceOpening(rpc: Rpc, source: Address, input: Address, trade: SourceTrade) {
  const result = await proveSourceOpening(rpc, source, input, trade);
  return typeof result === "bigint" ? result : null;
}

type DeferredReason = "account-read-failed" | "base-chain-mismatch" | "source-read-failed" | "awaiting-finality" |
  "quote-read-failed" | "market-unavailable" | "stale-quote";

export type DeferredReview = {
  id: string;
  revision: number;
  reason: DeferredReason | CopyCheck;
};

type Context = {
  rpc: Rpc;
  account: (token: Address) => Promise<{ state: string; cash: bigint; holding: bigint } | null>;
  quote: MarketQuote;
  now?: () => number;
  onDeferred?: (review: DeferredReview) => void;
};

export async function evaluateSignal(record: StrategyRecord, trade: SourceTrade, context: Context): Promise<CopyDecision | null> {
  const now = context.now ?? Date.now;
  const { strategy } = record;
  const checkedAt = now();
  const base = { id: "8453:" + trade.hash + ":" + trade.logIndex, revision: strategy.revision, trader: strategy.trader,
    hash: trade.hash, block: trade.block, logIndex: trade.logIndex, side: trade.side, symbol: trade.symbol, checkedAt };
  const reject = (reason: string): CopyDecision => ({ ...base, status: "rejected", reason });
  const defer = (reason: DeferredReview["reason"]) => {
    const timeCheck = sourceSignalTimeCheck(trade.timestamp, now());
    if (timeCheck) return reject(new CopyCheckError(timeCheck).message);
    context.onDeferred?.({ id: base.id, revision: base.revision, reason });
    return null;
  };
  const source = parseBaseAddress(strategy.trader), token = parseBaseAddress(trade.token);
  const asset = token && copyReleaseAsset(token);
  if (!source || !token || !asset || !isHash(trade.hash) || trade.block < 1 ||
      !Number.isSafeInteger(trade.block) || !Number.isSafeInteger(trade.logIndex) || trade.logIndex < 0 ||
      !["BUY", "SELL"].includes(trade.side) || ![trade.usdcRaw, trade.assetRaw].every(raw => /^[1-9]\d{0,77}$/.test(raw))) {
    return reject("Unverified trade or unsupported B20 token.");
  }
  if (asset.marketStatus !== "PASS") return reject(asset.reason);
  const factory = trade.factory;
  if (!factory || !aerodromeSlipstream.some(venue => same(venue.factory, factory))) {
    return reject("The source trade has no verified Aerodrome Slipstream factory.");
  }
  const timeCheck = sourceSignalTimeCheck(trade.timestamp, checkedAt);
  if (timeCheck) return reject(new CopyCheckError(timeCheck).message);
  let readFailure: DeferredReason = "account-read-failed";
  try {
    const account = await context.account(token);
    if (!account) return reject("A verified user-owned trading account is required.");
    if (account.state !== "owner-only" && account.state !== "verified-policy") {
      return reject("Trading account setup or sole ownership is unverified.");
    }
    const sell = trade.side === "SELL";
    if ((sell ? account.holding : account.cash) <= zero) return reject(sell ? "The trading account holds none of this B20 token." : "The trading account has insufficient USDC.");
    readFailure = "source-read-failed";
    if (await context.rpc.getChainId() !== 8453) return defer("base-chain-mismatch");
    const opening = await proveSourceOpening(context.rpc, source, sell ? token : settlement.address, trade);
    // In latest mode a lagging RPC node may not have the trade block yet. Retry next cycle for either side.
    if (opening === "awaiting-finality" && (sell || finalityLevel() === "latest")) return defer(opening);
    if (typeof opening !== "bigint") return reject("The source account's opening balance could not be proven.");
    const sizing = sizeCopy(trade, opening, account.cash, account.holding, BigInt(strategy.allocationRaw), BigInt(strategy.tradeLimitRaw));
    if (!sizing) return reject("The proportional amount is below the available budget or balance.");
    readFailure = "quote-read-failed";
    const result = await context.quote(token, sizing.amount, sell);
    if (!result || "code" in result && result.code === "market-unavailable") return defer("market-unavailable");
    if ("code" in result && result.code === "stale") return defer("stale-quote");
    if ("error" in result) return reject(result.error);
    const q = result.quote;
    const reviewedAt = now();
    const timeCheck = sourceSignalTimeCheck(trade.timestamp, reviewedAt);
    if (timeCheck) return reject(new CopyCheckError(timeCheck).message);
    const at = Math.floor(reviewedAt / 1000);
    if (q.expiresAt <= at || q.blockTimestamp > at + 10 || q.expiresAt !== q.blockTimestamp + quoteLifetimeSeconds) return defer("stale-quote");
    if (q.side !== trade.side || BigInt(q.usdcRaw) !== sizing.amount ||
        !aerodromeSlipstream.some(venue => same(venue.router, q.router)) || BigInt(q.inRangeLiquidityRaw) <= zero ||
        q.impactBps < 0 || q.impactBps > maxObservedPriceMoveBps || q.slippageBps !== copySlippageBps ||
        BigInt(q.tokenLimitRaw) <= zero) return reject("The quoted route exceeds the strategy's safety limits.");
    const tokenLimit = BigInt(q.tokenLimitRaw);
    if (sell && sizing.tokenCap !== null && tokenLimit > sizing.tokenCap) return reject("Selling would exceed the proportional token limit.");
    const quoted = sizing.amount * BigInt(trade.assetRaw);
    const reference = tokenLimit * BigInt(trade.usdcRaw);
    const adverse = BigInt(maxObservedPriceMoveBps);
    if (sell ? quoted * bps < reference * (bps - adverse) : quoted * bps > reference * (bps + adverse)) {
      return reject("The slippage-adjusted quote moved too far from the source fill.");
    }
    const { action: _action, ...quote } = q;
    return { ...base, status: "eligible", reason: "Market checks passed.",
      quote };
  } catch (error) {
    return defer(error instanceof CopyCheckError ? error.check : readFailure);
  }
}

export async function reviewNext(strategies: ReturnType<typeof createStrategies>, owner: Address,
  record: StrategyRecord, source: Monitor | null, context: Context) {
  const trade = nextSignal(record, source);
  if (!trade) return null;
  const decision = await evaluateSignal(record, trade, context);
  return decision && await strategies.recordDecision(owner, decision);
}
