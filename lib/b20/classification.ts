import {
  decodeEventLog, decodeFunctionData, size,
  type Address, type Hash, type Hex, type Log,
} from "viem";
import { reconcileRouted } from "./routed";
import { decodeToken, erc20Abi, sameAddress, swapTopic, swapTopics, transferTopic } from "./trade-logs";
import { routerAbi, settlement, slipstream, swapAbi } from "./venues";

export type Observation = {
  asset: { address: Address };
  from: Address; to: Address; raw: bigint; hash: Hash; blockHash: Hash; block: bigint; logIndex: number;
};

export type Receipt = {
  status: "success" | "reverted";
  from: Address;
  to: Address | null;
  logs: Log[];
};

type Transaction = {
  hash: Hash;
  blockHash: Hash | null;
  blockNumber: bigint | null;
  from: Address;
  to: Address | null;
  value: bigint;
  input: Hex;
};

export type TradeReaders = {
  transaction(hash: Hash): Promise<Transaction | null>;
  poolIdentity?(pool: Address, blockHash: Hash): Promise<{ factory: Address; spacing: number }>;
  pool(factory: Address, tokenIn: Address, tokenOut: Address, spacing: number, blockHash: Hash): Promise<Address>;
};

export type VerifiedTrade = {
  kind: "buy" | "sell";
  reason: string;
  factory: Address;
  router: Address;
  pool: Address;
  spacing: number;
  method: "exactInputSingle" | "exactOutputSingle" | "receipt";
  route?: {
    target: Address;
    attribution: { kind: "sender" } | { kind: "user-operation"; entryPoint: Address; hash: Hash; startIndex: number; index: number; gasCost: bigint; paymaster: Address };
  };
  swapIndex: number;
  settlementIndex: number;
  settlementRaw: bigint;
  poolDeltas: { stock: bigint; usdc: bigint };
};

export type Classification = VerifiedTrade | { kind: "transfer" | "unclassified"; reason: string };

const unclassified = (reason: string): Classification => ({ kind: "unclassified", reason });

export async function classifyTrade(
  event: Observation, wallet: Address, receipt: Receipt | null, confirmed: boolean, readers: TradeReaders,
): Promise<Classification> {
  if (receipt?.status === "reverted") return unclassified("The receipt reverted and cannot confirm a surviving transfer.");
  if (!receipt || !confirmed) return unclassified("The successful receipt and the observed transfer log could not be matched.");
  const target = receipt.to;
  if (!target) return unclassified("The receipt is for contract creation.");
  const swaps = receipt.logs.filter(log => log.topics[0] && swapTopics.has(log.topics[0]));
  const transfers = receipt.logs.filter(log => log.topics[0] === transferTopic);
  const deploy = slipstream.find(item => sameAddress(target, item.router));
  const directTransfer = sameAddress(target, event.asset.address) && swaps.length === 0 && transfers.length === 1;
  if (!deploy && !directTransfer) {
    if (readers.poolIdentity && swaps.length === 1 && swaps[0].topics[0] === swapTopic && transfers.length === 2) {
      return reconcileRouted(event, wallet, receipt, swaps[0], transfers, readers);
    }
    return unclassified(swaps.length > 1 ? "Multiple swap events indicate a route or split fill outside the supported proof." :
      swaps.length ? "The receipt contains a swap event, but the transaction does not target a supported Slipstream router." :
      "The receipt does not prove a supported swap or a standalone ERC-20 transfer call.");
  }

  let tx: Transaction | null;
  try {
    tx = await readers.transaction(event.hash);
  } catch {
    return unclassified("The transaction envelope is unavailable from Base RPC.");
  }
  if (!tx) return unclassified("The transaction envelope is unavailable from Base RPC.");
  if (!tx.blockHash || !tx.to || !sameAddress(tx.hash, event.hash) || !sameAddress(tx.blockHash, event.blockHash) ||
      tx.blockNumber !== event.block || !sameAddress(tx.from, receipt.from) || !sameAddress(tx.to, target) || tx.value !== BigInt(0)) {
    return unclassified("The transaction envelope does not match the receipt and supported zero-ETH route.");
  }

  if (directTransfer) {
    try {
      const call = decodeFunctionData({ abi: erc20Abi, data: tx.input });
      const [from, to, amount] = call.functionName === "transfer" ? [tx.from, ...call.args] : call.args;
      if (sameAddress(from, event.from) && sameAddress(to, event.to) && amount === event.raw) {
        return { kind: "transfer", reason: "The top-level ERC-20 transfer call matches the sole transfer log in the successful receipt." };
      }
    } catch { /* An unsupported call cannot prove a standalone transfer. */ }
    return unclassified("The direct token call does not match the observed transfer.");
  }
  if (!deploy) return unclassified("The transaction router is outside the supported deployments.");

  try {
    const { functionName, args: [args] } = decodeFunctionData({ abi: routerAbi, data: tx.input });
    if (!sameAddress(tx.from, wallet) || !sameAddress(args.recipient, wallet)) {
      return unclassified("The associated wallet is not both the top-level sender and calldata recipient.");
    }
    const buy = sameAddress(args.tokenIn, settlement.address) && sameAddress(args.tokenOut, event.asset.address);
    const sell = sameAddress(args.tokenIn, event.asset.address) && sameAddress(args.tokenOut, settlement.address);
    if (!buy && !sell) return unclassified("The calldata is outside the supported B20/USDC settlement pairs.");
    if (swaps.length !== 1 || swaps[0].topics[0] !== swapTopic || transfers.length !== 2) {
      return unclassified("Expected one Slipstream swap and exactly two token transfer logs. Extra or missing legs prevent a unique match.");
    }

    const log = swaps[0];
    if (log.removed || log.logIndex === null || log.topics.length !== 3 || size(log.data) !== 160) {
      return unclassified("The swap log is malformed.");
    }
    const { args: swap } = decodeEventLog({ abi: swapAbi, data: log.data, topics: log.topics });
    const inIsToken0 = args.tokenIn.toLowerCase() < args.tokenOut.toLowerCase();
    const amountIn = inIsToken0 ? swap.amount0 : swap.amount1;
    const amountOut = -(inIsToken0 ? swap.amount1 : swap.amount0);
    const exact = "amountIn" in args
      ? amountIn === args.amountIn && amountOut >= args.amountOutMinimum
      : amountOut === args.amountOut && amountIn <= args.amountInMaximum;
    if (!exact || amountIn <= 0 || amountOut <= 0 || !sameAddress(swap.sender, deploy.router) || !sameAddress(swap.recipient, wallet)) {
      return unclassified("Swap endpoints or amounts do not match the requested single-hop fill. Partial fills are excluded.");
    }

    const legs = transfers.map(decodeToken);
    const input = legs.find(leg => leg && sameAddress(leg.token, args.tokenIn) &&
      sameAddress(leg.from, wallet) && sameAddress(leg.to, log.address) && leg.value === amountIn);
    const output = legs.find(leg => leg && sameAddress(leg.token, args.tokenOut) &&
      sameAddress(leg.from, log.address) && sameAddress(leg.to, wallet) && leg.value === amountOut);
    if (!input || !output || (buy ? output.index : input.index) !== event.logIndex) {
      return unclassified("The two wallet settlement legs do not match the signed pool deltas and observed stock log.");
    }

    let registeredPool: Address;
    try {
      registeredPool = await readers.pool(deploy.factory, args.tokenIn, args.tokenOut, args.tickSpacing, event.blockHash);
    } catch {
      return unclassified("The official factory's historical pool mapping is unavailable from Base RPC.");
    }
    if (!sameAddress(registeredPool, log.address)) {
      return unclassified("The swap emitter does not match the official factory's pool mapping at the transaction block.");
    }

    return {
      kind: buy ? "buy" : "sell", factory: deploy.factory, router: deploy.router, pool: log.address, spacing: args.tickSpacing,
      method: functionName, swapIndex: log.logIndex, settlementIndex: buy ? input.index : output.index,
      settlementRaw: buy ? input.value : output.value,
      poolDeltas: { stock: buy ? -amountOut : amountIn, usdc: buy ? amountIn : -amountOut },
      reason: "The successful receipt matches an official single-hop router call, the historical factory pool, and both wallet settlement legs.",
    };
  } catch {
    return unclassified("The router calldata or swap log could not be decoded as a supported direct single-hop swap.");
  }
}
