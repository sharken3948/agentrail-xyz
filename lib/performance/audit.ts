import type { Address } from "viem";
import audit from "../../data/routed-wallet-audit.json";
import { b20Assets } from "../b20/assets";
import { settlement } from "../b20/venues";
import type { WalletAuditRow } from "../wallets/model";
import { analyzeWalletPerformance, type AuditSelection, type PerformanceObservation } from "./analytics";

const replay = audit.replay as WalletAuditRow[];
const key = (row: { wallet: string; hash: string; block: number }) => `${row.wallet.toLowerCase()}:${row.hash.toLowerCase()}:${row.block}`;
const details = new Map(audit.transactions.map(row => [key(row), row]));
const assets = new Map(b20Assets.map(asset => [asset.symbol, asset]));
export const auditedWallets = [...new Set(replay.map(row => row.wallet))];

export function auditedObservations(wallet: Address): PerformanceObservation[] {
  return replay.filter(row => row.wallet.toLowerCase() === wallet.toLowerCase()).flatMap(row => {
    const evidence = details.get(key(row));
    return row.transfer.flatMap(log => {
      const asset = assets.get(log.asset);
      if (!asset) return [];
      const buy = log.classification === "buy";
      const direction = buy ? "out" : "in";
      const usdc = evidence?.walletFlows.filter(flow => flow.token.toLowerCase() === settlement.address.toLowerCase());
      const stock = evidence?.walletFlows.find(flow => flow.token.toLowerCase() === asset.address.toLowerCase() &&
        flow.index === log.index && flow.raw === log.amount && flow.direction === (buy ? "in" : "out"));
      const trade = (buy || log.classification === "sell") && evidence?.after.length === 1 &&
        evidence.after[0] === log.classification && evidence.swaps.length === 1 &&
        stock && usdc?.length === 1 && usdc[0].direction === direction
        ? { raw: BigInt(usdc[0].raw), logIndex: usdc[0].index, swapLogIndex: evidence.swaps[0].index }
        : null;
      const classification = (buy || log.classification === "sell") && !trade ? "unclassified" : log.classification;
      return [{
        hash: row.hash, block: BigInt(row.block), blockHash: null, logIndex: log.index, asset,
        stockRaw: BigInt(log.amount), confirmed: row.query === "ok" && log.confirmed, classification,
        reason: classification === log.classification ? log.reason : "The audit could not match the recorded settlement.",
        settlement: trade, timestamp: null, executionFee: null, l1Fee: null,
        ...(trade && evidence ? { venue: { pool: evidence.swaps[0].pool as Address, factory: evidence.swaps[0].factory as Address } } : {}),
      }];
    });
  });
}

export function lookupAuditedPerformance(wallet: Address, selection?: AuditSelection) {
  const observations = auditedObservations(wallet);
  if (!selection) return observations.length ? analyzeWalletPerformance(wallet, observations, { source: "audit" }) : null;

  const scope = { source: "audit", selection } as const;
  const verified = new Set(analyzeWalletPerformance(wallet, observations, { source: "audit" }).trades.map(row => row.hash));
  const selected = observations
    .filter(row => row.asset.address === selection.asset.address && row.block >= selection.from && row.block <= selection.to)
    .map(row => (row.classification === "buy" || row.classification === "sell") && !verified.has(row.hash)
      ? { ...row, classification: "unclassified" as const, settlement: null, venue: undefined,
          reason: "The reviewed transaction did not establish a single verified trade." }
      : row);
  return selected.length ? analyzeWalletPerformance(wallet, selected, scope) : null;
}
