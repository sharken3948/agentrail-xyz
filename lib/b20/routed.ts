import { decodeEventLog, size, toEventSelector, type Address, type Log } from "viem";
import type { Classification, Observation, Receipt, TradeReaders, VerifiedTrade } from "./classification";
import { decodeToken, sameAddress } from "./trade-logs";
import { entryPointAbi, entryPoints, settlement, slipstream, swapAbi } from "./venues";

const approvalTopic = toEventSelector("Approval(address,address,uint256)");
const beforeTopic = toEventSelector(entryPointAbi[0]);
const operationTopic = toEventSelector(entryPointAbi[1]);

type Attribution = NonNullable<VerifiedTrade["route"]>["attribution"];

function attribute(wallet: Address, receipt: Receipt, target: Address, swapCaller: Address, scoped: number[]): Attribution | null {
  if (!entryPoints.some(entry => sameAddress(entry, target))) {
    return sameAddress(receipt.from, wallet) && sameAddress(swapCaller, target) ? { kind: "sender" } : null;
  }

  const eventLogs = receipt.logs.filter(log => sameAddress(log.address, target));
  const start = eventLogs.filter(log => log.topics[0] === beforeTopic);
  const end = eventLogs.filter(log => log.topics[0] === operationTopic);
  if (start.length !== 1 || end.length !== 1 || eventLogs.length !== 2 ||
      start[0].logIndex === null || end[0].logIndex === null) return null;
  const startIndex = start[0].logIndex;
  const index = end[0].logIndex;
  if (start[0].removed || end[0].removed || start[0].topics.length !== 1 || start[0].data !== "0x" ||
      end[0].topics.length !== 4 || size(end[0].data) !== 128 ||
      scoped.some(logIndex => logIndex <= startIndex || logIndex >= index)) return null;
  try {
    const { args } = decodeEventLog({ abi: entryPointAbi, eventName: "UserOperationEvent", data: end[0].data, topics: end[0].topics });
    if (!args.success || !sameAddress(args.sender, wallet)) return null;
    return { kind: "user-operation", entryPoint: target, hash: args.userOpHash, startIndex, index,
      gasCost: args.actualGasCost, paymaster: args.paymaster };
  } catch {
    return null;
  }
}

export async function reconcileRouted(
  event: Observation, wallet: Address, receipt: Receipt, swapLog: Log, transfers: Log[], readers: TradeReaders,
): Promise<Classification> {
  const reject = (reason: string): Classification => ({ kind: "unclassified", reason });
  const target = receipt.to;
  const pool = swapLog.address;
  if (!target || sameAddress(pool, wallet) || swapLog.logIndex === null || swapLog.removed ||
      swapLog.topics.length !== 3 || size(swapLog.data) !== 160) return reject("The routed swap log is malformed or has an unsupported boundary.");

  const legs = transfers.map(decodeToken);
  const stock = legs.find(leg => leg && sameAddress(leg.token, event.asset.address));
  const quote = legs.find(leg => leg && sameAddress(leg.token, settlement.address));
  if (!stock || !quote || stock.value <= 0 || quote.value <= 0 || stock.index >= swapLog.logIndex || quote.index >= swapLog.logIndex ||
      stock.index !== event.logIndex || stock.value !== event.raw || !sameAddress(stock.from, event.from) || !sameAddress(stock.to, event.to)) {
    return reject("The receipt does not contain one exact B20 leg and one USDC leg before the swap.");
  }
  const buy = sameAddress(stock.to, wallet) && sameAddress(stock.from, pool) &&
    sameAddress(quote.from, wallet) && sameAddress(quote.to, pool);
  const sell = sameAddress(stock.from, wallet) && sameAddress(stock.to, pool) &&
    sameAddress(quote.to, wallet) && sameAddress(quote.from, pool);
  if (!buy && !sell) return reject("The stock and USDC legs do not settle in opposite directions between the observed wallet and one pool.");

  let swap;
  try {
    swap = decodeEventLog({ abi: swapAbi, data: swapLog.data, topics: swapLog.topics }).args;
  } catch {
    return reject("The concentrated-liquidity swap log could not be decoded.");
  }
  const quoteIsToken0 = settlement.address.toLowerCase() < event.asset.address.toLowerCase();
  const stockDelta = quoteIsToken0 ? swap.amount1 : swap.amount0;
  const quoteDelta = quoteIsToken0 ? swap.amount0 : swap.amount1;
  if (stockDelta !== (buy ? -stock.value : stock.value) || quoteDelta !== (buy ? quote.value : -quote.value) ||
      !sameAddress(swap.recipient, wallet)) return reject("The signed pool deltas or swap recipient disagree with wallet settlement.");

  const attribution = attribute(wallet, receipt, target, swap.sender, [stock.index, quote.index, swapLog.logIndex]);
  if (!attribution) return reject("Wallet authorization could not be established from the top-level sender or a single successful ERC-4337 operation.");
  const hasExtraLogs = receipt.logs.some(log => {
    if (log === swapLog || transfers.includes(log)) return false;
    if (log.topics[0] === approvalTopic && (sameAddress(log.address, event.asset.address) || sameAddress(log.address, settlement.address))) return false;
    return !(attribution.kind === "user-operation" && sameAddress(log.address, attribution.entryPoint) &&
      (log.logIndex === attribution.startIndex || log.logIndex === attribution.index));
  });
  if (hasExtraLogs) return reject("Additional receipt logs prevent isolation of one swap from liquidity or other activity.");

  try {
    const tx = await readers.transaction(event.hash);
    if (!tx?.to || !tx.blockHash || !sameAddress(tx.hash, event.hash) || !sameAddress(tx.blockHash, event.blockHash) ||
        tx.blockNumber !== event.block || !sameAddress(tx.from, receipt.from) || !sameAddress(tx.to, target) || tx.value !== BigInt(0)) {
      return reject(tx ? "The transaction envelope does not match the supported zero-ETH route." : "The transaction envelope is unavailable from Base RPC.");
    }
    const identity = await readers.poolIdentity?.(pool, event.blockHash);
    if (!identity || !slipstream.some(venue => sameAddress(venue.factory, identity.factory))) {
      return reject("The pool factory is outside the independently verified Slipstream deployments.");
    }
    const registered = await readers.pool(identity.factory, event.asset.address, settlement.address, identity.spacing, event.blockHash);
    if (!sameAddress(registered, pool)) return reject("The emitter is not the historical factory pool for this pair and spacing.");
    return {
      kind: buy ? "buy" : "sell", factory: identity.factory, pool, spacing: identity.spacing,
      method: "receipt", router: swap.sender, swapIndex: swapLog.logIndex, settlementIndex: quote.index, settlementRaw: quote.value,
      route: { target, attribution }, poolDeltas: { stock: stockDelta, usdc: quoteDelta },
      reason: "A single authenticated pool swap matches the two opposing wallet settlement logs exactly, with transaction sender or scoped UserOperation attribution.",
    };
  } catch {
    return reject("The transaction envelope or historical pool proof is unavailable from Base RPC.");
  }
}
