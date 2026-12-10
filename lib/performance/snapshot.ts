import { parseBaseAddress } from "@/lib/wallets/model";

type Activity = [transfers: number, block: number, time: number];
type AgentEvidence = { id: string; hash: string; block: number; transactionIndex: number; logIndex: number };
type TradeEvidence = {
  hash: string;
  block: number;
  side: "BUY" | "SELL";
  symbol: string;
  asset: string;
  usdc: number;
  verifiedBasis: boolean;
};
type Performance = {
  agents: AgentEvidence[];
  buys: number;
  sells: number;
  volume: number;
  realized: number | null;
  pricedSales: number;
  pnlStatus: "VERIFIED_FIFO_SUBSET_BEFORE_NETWORK_FEES" | "TRADE_SETTLEMENT_ONLY" | "NO_CONFIRMED_TRADE_PNL_UNAVAILABLE";
  block: number;
  time: number;
  analyzedTransactions: number;
  trades: TradeEvidence[];
};
export type WalletRecord = { wallet: string; activity: Activity } & (
  | { status: "VERIFIED"; performance: Performance }
  | { status: "CANDIDATE_UNVERIFIED" | "DISCOVERY_UNRESOLVED"; performance: null }
);
export type RankedWallet = { wallet: string; performance: Performance };
type Range = { from: number; to: number };

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
const nonnegative = (value: unknown): value is number => integer(value) && value >= 0;
const positive = (value: unknown): value is number => integer(value) && value > 0;
const address = (value: unknown): value is string =>
  typeof value === "string" && /^0x[0-9a-f]{40}$/.test(value) && !/^0x0+$/.test(value);
const hash = (value: unknown): value is string => typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value);
const date = (value: unknown): value is number => positive(value) && value <= 253_402_300_799;
const inRange = (block: unknown, range: Range): block is number =>
  integer(block) && block >= range.from && block <= range.to;

function validAgent(value: unknown, range: Range): value is AgentEvidence {
  return record(value) && typeof value.id === "string" && /^[1-9]\d{0,77}$/.test(value.id) &&
    hash(value.hash) && inRange(value.block, range) && nonnegative(value.transactionIndex) && nonnegative(value.logIndex);
}

function validTrade(value: unknown, range: Range): value is TradeEvidence {
  return record(value) && hash(value.hash) && inRange(value.block, range) && address(value.asset) &&
    typeof value.symbol === "string" && (value.side === "BUY" || value.side === "SELL") &&
    positive(value.usdc) && typeof value.verifiedBasis === "boolean" && (value.side === "SELL" || !value.verifiedBasis);
}

function validPerformance(value: unknown, range: Range, activity: Activity): value is Performance {
  if (!record(value) || !Array.isArray(value.agents) || !value.agents.length || !Array.isArray(value.trades) ||
      !nonnegative(value.buys) || !nonnegative(value.sells) || !nonnegative(value.volume) ||
      !nonnegative(value.pricedSales) || !positive(value.analyzedTransactions) ||
      !inRange(value.block, range) || value.block > activity[1] || !date(value.time) || value.time > activity[2]) return false;

  const latestBlock = value.block;
  const agents = value.agents.filter((agent): agent is AgentEvidence => validAgent(agent, range));
  const trades = value.trades.filter((trade): trade is TradeEvidence => validTrade(trade, range));
  if (agents.length !== value.agents.length || new Set(agents.map(agent => agent.id)).size !== agents.length ||
      agents.some(agent => agent.block > latestBlock) || trades.length !== value.trades.length ||
      new Set(trades.map(trade => trade.hash)).size !== trades.length ||
      trades.some(trade => trade.block > latestBlock)) return false;

  const buys = trades.filter(trade => trade.side === "BUY").length;
  const priced = trades.filter(trade => trade.verifiedBasis).length;
  const status = priced ? "VERIFIED_FIFO_SUBSET_BEFORE_NETWORK_FEES" :
    trades.length ? "TRADE_SETTLEMENT_ONLY" : "NO_CONFIRMED_TRADE_PNL_UNAVAILABLE";
  return buys === value.buys && trades.length - buys === value.sells && priced === value.pricedSales &&
    trades.length <= value.analyzedTransactions && trades.reduce((sum, trade) => sum + trade.usdc, 0) === value.volume &&
    value.pnlStatus === status && (priced ? integer(value.realized) : value.realized === null);
}

export function createWalletSnapshot(data: unknown) {
  if (!record(data) || !positive(data.from) || !positive(data.to) || data.from > data.to ||
      !record(data.participants) || !record(data.profiles) || !Array.isArray(data.candidates)) {
    throw new Error("Invalid B20 wallet snapshot");
  }

  const range = { from: data.from, to: data.to };
  const participants = new Map<string, WalletRecord>();
  const { candidates: candidateWallets, participants: activityRows, profiles } = data;
  const candidates = new Set(candidateWallets);
  const verified: RankedWallet[] = [];
  if (candidates.size !== candidateWallets.length ||
      candidateWallets.some(wallet => !address(wallet) || !Object.hasOwn(activityRows, wallet) ||
        Object.hasOwn(profiles, wallet))) throw new Error("Invalid B20 wallet candidates");

  for (const [wallet, activity] of Object.entries(activityRows)) {
    if (!address(wallet) || !Array.isArray(activity) || activity.length !== 3 ||
        !positive(activity[0]) || !inRange(activity[1], range) || !date(activity[2])) {
      throw new Error(`Malformed B20 participant: ${wallet}`);
    }
    const observation: Activity = [activity[0], activity[1], activity[2]];
    if (Object.hasOwn(profiles, wallet)) {
      const performance = profiles[wallet];
      if (!validPerformance(performance, range, observation)) throw new Error(`Malformed B20 performance: ${wallet}`);
      participants.set(wallet, { wallet, activity: observation, status: "VERIFIED", performance });
      verified.push({ wallet, performance });
    } else {
      const status = candidates.has(wallet) ? "CANDIDATE_UNVERIFIED" : "DISCOVERY_UNRESOLVED";
      participants.set(wallet, { wallet, activity: observation, status, performance: null });
    }
  }
  if (Object.keys(profiles).some(wallet => !participants.has(wallet))) throw new Error("B20 profile has no participant");

  const ranked = verified.filter(({ performance }) => performance.buys + performance.sells > 0);
  return {
    range,
    size: participants.size,
    lookup(input: unknown) {
      const wallet = parseBaseAddress(typeof input === "string" ? input.trim() : input);
      return wallet ? participants.get(wallet.toLowerCase()) ?? null : null;
    },
    verifiedProfiles(sort: LeaderboardSort) {
      return sortWallets(verified, sort);
    },
    leaderboard(sort: LeaderboardSort) {
      return sortWallets(ranked, sort);
    },
  };
}

export type LeaderboardSort = "volume" | "trades";
const tradeCount = ({ performance }: RankedWallet) => performance.buys + performance.sells;

function sortWallets(rows: RankedWallet[], sort: LeaderboardSort) {
  return [...rows].sort((left, right) => {
    const byVolume = right.performance.volume - left.performance.volume;
    const byTrades = tradeCount(right) - tradeCount(left);
    return (sort === "trades" ? byTrades || byVolume : byVolume || byTrades) || left.wallet.localeCompare(right.wallet);
  });
}
