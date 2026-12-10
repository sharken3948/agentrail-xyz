import type { FollowTradeEvidence } from "./copyability";

export type FollowedTrade = FollowTradeEvidence & { symbol: string };
export type FollowFeed = { wallet: string; trades: FollowedTrade[] };
export type FollowEntry = { wallet: string; baseline: string[] };

const followKey = "agentrail:followed-agents:v1";
export const followListChanged = "agentrail:followed-agents";

export function readFollowList(): FollowEntry[] {
  return JSON.parse(localStorage.getItem(followKey) ?? "[]");
}

export function writeFollowList(entries: FollowEntry[]) {
  localStorage.setItem(followKey, JSON.stringify(entries));
  window.dispatchEvent(new Event(followListChanged));
}

export async function getFollowFeed(wallet: string): Promise<FollowFeed> {
  const response = await fetch("/api/v1/b20/followed-activity?" + new URLSearchParams({ wallet }), {
    cache: "no-store", signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

export function newlyAvailableTrades(entry: FollowEntry, feed: FollowFeed) {
  const baseline = new Set(entry.baseline);
  return feed.trades.filter(trade => !baseline.has(trade.hash));
}
