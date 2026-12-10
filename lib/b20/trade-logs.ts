import { decodeEventLog, parseAbi, size, toEventSelector, type Log } from "viem";
import { swapAbi } from "./venues";

export const erc20Abi = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "function transfer(address to, uint256 value) returns (bool)",
  "function transferFrom(address from, address to, uint256 value) returns (bool)",
]);
export const transferTopic = toEventSelector(erc20Abi[0]);
export const swapTopic = toEventSelector(swapAbi[0]);
const classicSwapTopic = toEventSelector("Swap(address,address,uint256,uint256,uint256,uint256)");
const v4SwapTopic = toEventSelector("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)");
export const swapTopics = new Set([swapTopic, classicSwapTopic, v4SwapTopic]);

export const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function decodeToken(log: Log) {
  if (log.removed || log.topics.length !== 3 || size(log.data) !== 32 || log.logIndex === null) return null;
  try {
    const { args } = decodeEventLog({ abi: [erc20Abi[0]], data: log.data, topics: log.topics });
    return { ...args, token: log.address, index: log.logIndex };
  } catch {
    return null;
  }
}

