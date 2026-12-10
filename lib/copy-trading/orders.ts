import { findB20Asset } from "@/lib/b20/assets";
import { parseBaseAddress } from "@/lib/wallets/model";
import type { Strategy } from "./model";
import type { Monitor } from "./monitor";

const maxSignalAgeMs = 30 * 60_000;

export function reviewOrder(strategy: Strategy, source: Monitor | null, now: number) {
  if (strategy.status !== "monitoring" || source?.status !== "checked") return { reason: "Check the finalized source activity first." };
  const trade = source.trades[0];
  if (!trade || trade.timestamp * 1000 < Math.max(strategy.updatedAt, now - maxSignalAgeMs) || trade.timestamp * 1000 > now) {
    return { reason: "There is no fresh verified trade since monitoring started." };
  }
  if (trade.side === "SELL") return { reason: "A sell requires a reconciled B20 position in a funded trading account." };
  const token = parseBaseAddress(trade.token);
  if (!token || !findB20Asset(token)) return { reason: "This asset is outside the monitored stock list." };
  const leaderAmount = BigInt(trade.usdcRaw);
  const allocation = BigInt(strategy.allocationRaw);
  const limit = BigInt(strategy.tradeLimitRaw);
  const amount = [leaderAmount, allocation, limit].reduce((min, value) => value < min ? value : min);
  if (amount <= BigInt(0)) return { reason: "No budget is available for review." };
  return { token, trade, amount };
}
