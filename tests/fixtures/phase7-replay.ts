import {
  decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, toHex,
  type Address, type Hash, type Hex, type Log,
} from "viem";
import { decodeTransfer, transferEvent, type B20Client } from "../../lib/b20/evidence";
import { factoryAbi, poolIdentityAbi, swapAbi } from "../../lib/b20/venues";
import captured from "./phase7-trades.json";

// The capture contains transaction envelopes, receipt events, and reviewed pool metadata.
// Re-encode decoded event arguments and preserve opaque events byte for byte.
export const phase7Trades = captured.map(trade => {
  const logs = trade.events.map(event => {
    let topics: Log["topics"];
    let data: Hex;
    if (event.eventName === "Transfer" && event.args) {
      const { from, to, value } = event.args;
      topics = encodeEventTopics({ abi: [transferEvent], eventName: "Transfer",
        args: { from: from as Address, to: to as Address } }) as Log["topics"];
      data = encodeAbiParameters([{ type: "uint256" }], [BigInt(value!)]);
    } else if (event.eventName === "Swap" && event.args) {
      const { sender, recipient, amount0, amount1, sqrtPriceX96, liquidity, tick } = event.args;
      topics = encodeEventTopics({ abi: swapAbi, eventName: "Swap",
        args: { sender: sender as Address, recipient: recipient as Address } }) as Log["topics"];
      data = encodeAbiParameters([
        { type: "int256" }, { type: "int256" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" },
      ], [BigInt(amount0!), BigInt(amount1!), BigInt(sqrtPriceX96!), BigInt(liquidity!), tick!]);
    } else {
      topics = event.topics as Log["topics"];
      data = event.data as Hex;
    }
    return {
      address: event.address as Address, blockHash: trade.blockHash as Hash, blockNumber: BigInt(trade.block),
      data, logIndex: event.index, removed: false, topics, transactionHash: trade.hash as Hash, transactionIndex: 0,
    } satisfies Log;
  });
  return { ...trade, logs, wallet: trade.wallet as Address, hash: trade.hash as Hash };
});

type ScanClient = B20Client & { getChainId(): Promise<number> };

type LogQuery = { address: Address | Address[]; fromBlock: bigint; toBlock: bigint; args: { from?: Address; to?: Address } };
type Call = { address: Address; functionName: string; blockHash: Hash; requireCanonical: boolean; args?: readonly unknown[] };
const lower = (value: unknown) => String(value).toLowerCase();
const equal = (left: unknown, right: unknown) => lower(left) === lower(right);

export function findCapturedLogs({ address, fromBlock, toBlock, args }: LogQuery) {
  const addresses = [address].flat().map(lower);
  const wallet = args.from ?? args.to;
  if (!wallet) throw new Error("Missing wallet filter.");
  return phase7Trades.flatMap(trade => trade.logs.filter(log => {
    if (!addresses.includes(lower(log.address)) || log.blockNumber < fromBlock || log.blockNumber > toBlock) return false;
    const row = decodeTransfer(log, wallet);
    return row && (args.from ? equal(row.from, wallet) : equal(row.to, wallet));
  }));
}

export function readCapturedPool(call: Call) {
  const pool = phase7Trades.find(trade => equal(trade.blockHash, call.blockHash))?.pool;
  if (!pool || !call.requireCanonical) throw new Error("Unavailable historical state.");
  if (equal(call.address, pool.address)) {
    if (call.functionName === "factory") return pool.factory as Address;
    if (call.functionName === "tickSpacing") return pool.tickSpacing;
  }
  if (equal(call.address, pool.factory) && call.functionName === "getPool") {
    const [a, b, spacing] = call.args ?? [];
    if (spacing === pool.tickSpacing && [a, b].map(lower).sort().join() === [pool.token0, pool.token1].map(lower).sort().join()) {
      return pool.address as Address;
    }
  }
  throw new Error("This historical call was not captured.");
}

export function replayClient() {
  const calls: Call[] = [];
  const client = {
    async getChainId() { return 8453; },
    async getLogs(params: LogQuery) { return findCapturedLogs(params); },
    async getBlock(params: { blockTag?: string; blockNumber?: bigint }) {
      if (params.blockTag === "finalized") return { number: BigInt(Math.max(...phase7Trades.map(trade => trade.block))) };
      const trade = phase7Trades.find(row => BigInt(row.block) === params.blockNumber);
      if (trade) return { number: BigInt(trade.block), hash: trade.blockHash };
      throw new Error("Block unavailable in capture.");
    },
    async getTransaction({ hash }: { hash: Hash }) {
      const trade = phase7Trades.find(item => item.hash === hash);
      if (!trade) return null;
      return { ...trade, value: BigInt(trade.value), blockNumber: BigInt(trade.block) };
    },
    async getTransactionReceipt({ hash }: { hash: Hash }) {
      const trade = phase7Trades.find(item => item.hash === hash);
      if (!trade) throw new Error("Unknown fixture receipt.");
      return { ...trade, transactionHash: hash, blockNumber: BigInt(trade.block) };
    },
    async readContract(call: Call) {
      calls.push(call);
      return readCapturedPool(call);
    },
  } as unknown as ScanClient;
  return { client, calls };
}

// Feed the real API transport a JSON-RPC-shaped version of the same capture.
export function replayFetch(calls: Call[], methods: string[]): typeof fetch {
  return async (_input, init) => {
    const { id, method, params = [] } = JSON.parse(String(init?.body));
    methods.push(method);
    const respond = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    const logValues = (log: Log) => ({
      ...log, blockNumber: toHex(log.blockNumber!), logIndex: toHex(log.logIndex!), transactionIndex: "0x0",
    });
    try {
      switch (method) {
        case "eth_chainId": return respond("0x2105");
        case "eth_getBlockByNumber": {
          if (params[0] === "finalized") return respond({ number: toHex(Math.max(...phase7Trades.map(trade => trade.block))) });
          const trade = phase7Trades.find(row => BigInt(row.block) === BigInt(params[0]));
          if (!trade) break;
          return respond({ number: toHex(trade.block), hash: trade.blockHash });
        }
        case "eth_getLogs": {
          const { address, fromBlock, toBlock, topics } = params[0];
          const indexedWallet = (value: string): Address => `0x${value.slice(-40)}`;
          const args = topics[1] ? { from: indexedWallet(topics[1]) } : { to: indexedWallet(topics[2]) };
          return respond(findCapturedLogs({ address, args, fromBlock: BigInt(fromBlock), toBlock: BigInt(toBlock) }).map(logValues));
        }
        case "eth_getTransactionByHash":
        case "eth_getTransactionReceipt": {
          const trade = phase7Trades.find(item => item.hash === params[0]);
          if (!trade) return respond(null);
          const common = { blockHash: trade.blockHash, blockNumber: toHex(trade.block),
            from: trade.from, to: trade.to, transactionIndex: "0x0", type: "0x2" };
          return respond(method === "eth_getTransactionByHash" ?
            { ...common, hash: trade.hash, input: trade.input, value: toHex(BigInt(trade.value)) } :
            { ...common, transactionHash: trade.hash, status: "0x1", logs: trade.logs.map(logValues) });
        }
        case "eth_call": {
          const [{ to: address, data }, { blockHash, requireCanonical }] = params;
          const abi = [...poolIdentityAbi, ...factoryAbi] as const;
          const { functionName, args } = decodeFunctionData({ abi, data });
          const call = { address, functionName, args, blockHash, requireCanonical };
          calls.push(call);
          const result = readCapturedPool(call);
          return respond(encodeFunctionResult({ abi, functionName, result }));
        }
      }
    } catch {
      // The capture omits block timestamps and token scaling reads.
    }
    return Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message: "Unavailable in capture" } });
  };
}
