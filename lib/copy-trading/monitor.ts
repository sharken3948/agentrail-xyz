import "server-only";

import { erc20Abi, parseAbiItem, type Address, type Hash } from "viem";
import { b20Assets } from "@/lib/b20/assets";
import { scanB20 } from "@/lib/b20/evidence";
import { createBaseRpc } from "@/lib/base/rpc";
import { identityRegistry, identityRegistryAbi } from "@/lib/identity/registry";
import { updateRecord, type AtomicStore } from "@/lib/storage/atomic";
import { traderDirectory } from "./traders";
import { compareSignals } from "./strategies";
import { settledTag } from "./finality";

const metadataEvent = parseAbiItem("event MetadataSet(uint256 indexed agentId, string indexed indexedMetadataKey, string metadataKey, bytes metadataValue)");
const registrationEvent = parseAbiItem("event Registered(uint256 indexed agentId, string agentURI, address indexed owner)");
const upgradeEvent = parseAbiItem("event Upgraded(address indexed implementation)");
const ownershipEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)");
// Base produces about 4,650 blocks per worker cycle. Keep the same number of
// filtered log queries and receipt proofs while leaving room to catch up.
export const copyMonitorWindow = 10_000;
const span = BigInt(copyMonitorWindow);
const key = (wallet: string) => "copy-monitor:" + wallet.toLowerCase();
// Latest mode scans up to about this many seconds below the latest block, so a load-balanced RPC backend that is
// slightly behind still has every scanned block. The block count follows the measured block rate (Base produced
// about 5 blocks per second on 2026-12-10, so about 15 blocks). Finalized mode is unaffected.
export const latestSafetyLagSeconds = 3;
const rateSampleBlocks = 100;
// Blocks to stay behind latest, from the seconds spanned by the last rateSampleBlocks blocks. Between 1 and 300.
export function latestSafetyLagBlocks(sampleSpanSeconds: number, sampleBlocks = rateSampleBlocks) {
  if (!Number.isFinite(sampleSpanSeconds) || sampleSpanSeconds <= 0) return 300;
  return Math.min(300, Math.max(1, Math.ceil(latestSafetyLagSeconds * sampleBlocks / sampleSpanSeconds)));
}

export type SourceTrade = { hash: string; logIndex: number; block: number; timestamp: number;
  side: "BUY" | "SELL"; token: string; symbol: string; usdcRaw: string; assetRaw: string; factory?: Address };
export type Monitor = {
  agentId: string; from: number; through: number; blockHash: Hash; checkedAt: number;
  status: "checked" | "catching-up" | "identity-changed" | "gap";
  trades: SourceTrade[];
  positions: { token: string; symbol: string; balanceRaw: string; decimals: number }[] | null;
};

export async function readMonitor(store: AtomicStore, wallet: string): Promise<Monitor | null> {
  const { value } = await store.read(key(wallet));
  return value ? JSON.parse(value) as Monitor : null;
}

export async function monitorWallet(store: AtomicStore, wallet: Address, agentId: string,
  client: ReturnType<typeof createBaseRpc>, signal: AbortSignal, logClient = client, registrationBlock?: bigint) {
  const id = BigInt(agentId);
  let source = await readMonitor(store, wallet);
  if (source && source.agentId !== agentId) return { status: "different-identity" } as const;
  if (source?.status === "gap" || source?.status === "identity-changed") return { status: source.status, monitor: source } as const;
  const commit = (next: Monitor) => updateRecord<{ status: Monitor["status"] | "conflict"; monitor?: Monitor }>(store, key(wallet), value => {
    if (JSON.stringify(value) !== JSON.stringify(source)) return { result: { status: "conflict" as const } };
    return { result: { status: next.status, monitor: next }, value: next };
  });
  const stop = (status: "gap" | "identity-changed") => source ? commit({ ...source, status, checkedAt: Date.now() }) : { status };
  if (await client.getChainId() !== 8453) return { status: "unavailable" } as const;
  // The settled head: finalized by default. In beta instant mode (AGENTRAIL_FINALITY_LEVEL=latest) the latest block
  // minus latestSafetyLagBlocks, so a load-balanced RPC backend that is a block or two behind still has every scanned block.
  const tag = settledTag();
  const tip = await client.getBlock({ blockTag: tag });
  let finalized = tip;
  if (tag === "latest" && tip.number !== null && tip.number > BigInt(rateSampleBlocks)) {
    const sample = await client.getBlock({ blockNumber: tip.number - BigInt(rateSampleBlocks) });
    const lag = latestSafetyLagBlocks(Number(tip.timestamp) - Number(sample.timestamp));
    finalized = await client.getBlock({ blockNumber: tip.number - BigInt(lag) });
  }
  const head = finalized.number;
  const initialFloor = BigInt(traderDirectory.through);
  if (!finalized.hash || head === null || head <= initialFloor) return { status: "unavailable" } as const;

  const readBinding = (blockHash: Hash) => client.readContract({ address: identityRegistry, abi: identityRegistryAbi,
    functionName: "getAgentWallet", args: [id], blockHash, requireCanonical: true });
  if (!source && registrationBlock !== undefined) {
    if (registrationBlock < initialFloor || registrationBlock > head) return { status: "invalid-registration" } as const;
    const block = registrationBlock === head ? finalized : await client.getBlock({ blockNumber: registrationBlock });
    if (!block.hash || block.number !== registrationBlock) return { status: "unavailable" } as const;
    const logs = await client.getLogs({
      address: identityRegistry, blockHash: block.hash, event: registrationEvent, args: { agentId: id }, strict: true,
    });
    if (!logs.some(log => !log.removed && log.blockHash === block.hash && log.blockNumber === registrationBlock &&
        log.address.toLowerCase() === identityRegistry.toLowerCase() && log.args.agentId === id)) {
      return { status: "invalid-registration" } as const;
    }
    if ((await readBinding(block.hash)).toLowerCase() !== wallet.toLowerCase()) return { status: "identity-changed" } as const;

    signal.throwIfAborted();
    // The registration block establishes the binding. Trade coverage begins in the next block.
    const checkpoint: Monitor = { agentId, from: Number(registrationBlock) + 1, through: Number(registrationBlock),
      blockHash: block.hash, checkedAt: Date.now(), status: registrationBlock < head ? "catching-up" : "checked",
      trades: [], positions: null };
    const seeded = await commit(checkpoint);
    if (seeded.status === "conflict" || registrationBlock === head) return seeded;
    source = checkpoint;
  }

  const anchor = source ? await client.getBlock({ blockNumber: BigInt(source.through) }) : null;
  if (source && anchor?.hash !== source.blockHash) return stop("gap");
  // An older finalized head with a matching checkpoint is a stale read. Wait
  // for a current finalized head before scanning or changing the checkpoint.
  if (source && head < BigInt(source.through)) return { status: "unavailable" } as const;
  const start = head - span + BigInt(1);
  const from = source ? BigInt(source.through) + BigInt(1) : start > initialFloor ? start : initialFloor + BigInt(1);
  if (from > head) return { status: "unchanged", monitor: source } as const;

  const before = anchor ?? await client.getBlock({ blockNumber: from - BigInt(1) });
  if (!before.hash || (await readBinding(before.hash)).toLowerCase() !== wallet.toLowerCase()) return stop("identity-changed");
  let through = from + span - BigInt(1) < head ? from + span - BigInt(1) : head;
  if (logClient !== client) {
    const [logChain, logOpening] = await Promise.all([
      logClient.getChainId(), logClient.getBlock({ blockNumber: from - BigInt(1) }),
    ]);
    if (logChain !== 8453 || logOpening.hash !== before.hash) return { status: "unavailable" } as const;
  }
  const scanClient = { ...client, getLogs: logClient.getLogs };
  const scan = (end: bigint) => scanB20(scanClient, wallet, { from: String(from), to: String(end) },
    { signal, maxLogs: 12, windowBlocks: copyMonitorWindow, headTag: settledTag() });
  let result = await scan(through);
  if (result.status === "too-dense" && through > from) {
    through = from + (through - from) / BigInt(2);
    result = await scan(through);
  }
  if (result.status !== "ok") return { status: result.status, ...("reason" in result && { reason: result.reason }) } as const;
  if (result.next || result.discardedLogs || result.rows.some(row => !row.confirmed || row.timestamp === null ||
      row.evidenceGaps.some(gap => gap !== "BLOCK_END_SCALING_UNAVAILABLE"))) return { status: "incomplete" } as const;
  const range = { address: identityRegistry, fromBlock: from, toBlock: through } as const;
  const [closing, logClosing, metadata, ownership, upgrades] = await Promise.all([
    client.getBlock({ blockNumber: through }),
    logClient !== client ? logClient.getBlock({ blockNumber: through }) : null,
    logClient.getLogs({ ...range, event: metadataEvent, args: { agentId: id }, strict: true }),
    logClient.getLogs({ ...range, event: ownershipEvent, args: { tokenId: id }, strict: true }),
    logClient.getLogs({ ...range, event: upgradeEvent, strict: true }),
  ]);
  if (!closing.hash || closing.number !== through || through === head && closing.hash !== finalized.hash) return stop("gap");
  if (logClient !== client && logClosing?.hash !== closing.hash) return { status: "unavailable" } as const;
  // Reject the entire interval on a possible binding change. Block-end reads alone cannot prove intra-block identity.
  if (upgrades.length) return stop("gap");
  if (ownership.length || metadata.some(log => log.args.metadataKey === "agentWallet") ||
      (await readBinding(closing.hash)).toLowerCase() !== wallet.toLowerCase()) return stop("identity-changed");

  const trades: SourceTrade[] = result.rows.flatMap(row => {
    const proof = row.classification;
    return proof.kind === "buy" || proof.kind === "sell" ? [{
      hash: row.hash, logIndex: proof.swapIndex, block: Number(row.block), timestamp: Number(row.timestamp),
      side: proof.kind === "buy" ? "BUY" : "SELL", token: row.asset.address.toLowerCase(), symbol: row.asset.symbol,
      usdcRaw: String(proof.settlementRaw), assetRaw: String(row.raw), factory: proof.factory,
    }] : [];
  });
  const dedup = new Map([...trades, ...source?.trades ?? []].map(trade => [trade.hash + ":" + trade.logIndex, trade]));
  const positions = await client.multicall({ blockNumber: through, allowFailure: true,
    contracts: b20Assets.flatMap(asset => [
      { address: asset.address, abi: erc20Abi, functionName: "balanceOf" as const, args: [wallet] as const },
      { address: asset.address, abi: erc20Abi, functionName: "decimals" as const },
    ]),
  }).then(rows => rows.every(row => row.status === "success") ? b20Assets.map((asset, index) => ({
    token: asset.address.toLowerCase(), symbol: asset.symbol, balanceRaw: String(rows[index * 2].result),
    decimals: Number(rows[index * 2 + 1].result),
  })).filter(asset => BigInt(asset.balanceRaw) > BigInt(0)) : null).catch(() => null);
  const [openingAgain, closingAgain] = await Promise.all([
    client.getBlock({ blockNumber: from - BigInt(1) }), client.getBlock({ blockNumber: through }),
  ]);
  signal.throwIfAborted();
  if (openingAgain.hash !== before.hash || closingAgain.hash !== closing.hash) return stop("gap");
  if (trades.length) {
    const archiveKey = key(wallet) + ":range:" + before.hash + ":" + closing.hash;
    const proof = JSON.stringify({ agentId, from: Number(from), through: Number(through), trades });
    if (!await store.swap(archiveKey, null, proof) && (await store.read(archiveKey)).value !== proof) return stop("gap");
  }
  return commit({
    agentId, from: source?.from ?? Number(from), through: Number(through), blockHash: closing.hash,
    checkedAt: Date.now(), status: through < head ? "catching-up" : "checked",
    trades: [...dedup.values()].sort((a, b) => compareSignals(b, a)).slice(0, 40), positions,
  });
}

function monitorEndpoint() {
  const alchemy = process.env.ALCHEMY_API_KEY?.trim();
  return process.env.BASE_RPC_URL?.trim() ||
    (alchemy && /^[\w-]{10,128}$/.test(alchemy) ? "https://base-mainnet.g.alchemy.com/v2/" + alchemy : null);
}

export function monitorClient(signal: AbortSignal) {
  const endpoint = monitorEndpoint();
  if (!endpoint) return null;
  const client = createBaseRpc(signal, endpoint);
  const finalizedEndpoint = process.env.AGENTRAIL_COPY_FINALITY_RPC_URL?.trim();
  return finalizedEndpoint && finalizedEndpoint !== endpoint
    ? withVerifiedFinality(client, createBaseRpc(signal, finalizedEndpoint)) : client;
}

export function withVerifiedFinality(client: ReturnType<typeof createBaseRpc>, finality: ReturnType<typeof createBaseRpc>) {
  type GetBlock = typeof client.getBlock;
  const getBlock = async (args: Parameters<GetBlock>[0]) => {
    if (args?.blockTag !== "finalized") return client.getBlock(args);
    const [chain, block] = await Promise.all([finality.getChainId(), finality.getBlock(args)]);
    if (chain !== 8453 || block.number === null || !block.hash) {
      throw new Error("The finalized RPC did not return a Base Mainnet block.");
    }
    const canonical = await client.getBlock({ blockNumber: block.number });
    if (canonical.number !== block.number || canonical.hash !== block.hash || canonical.timestamp !== block.timestamp) {
      throw new Error("The finalized block differs between the configured Base RPCs.");
    }
    return block;
  };
  return { ...client, getBlock: getBlock as GetBlock };
}

export function monitorLogClient(signal: AbortSignal) {
  const endpoint = monitorEndpoint();
  if (!endpoint) return undefined;
  const host = new URL(endpoint).hostname;
  if (host !== "mainnet.base.org" && !host.endsWith(".alchemy.com")) return undefined;
  // The public Base endpoint and some Alchemy plans limit broad eth_getLogs requests.
  // Reuse the wallet refresh worker's independent Base log reader.
  return createBaseRpc(signal, "https://base-rpc.publicnode.com");
}
