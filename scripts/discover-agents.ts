import "server-only";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isAddress, parseAbiItem, zeroAddress, type Address, type Hash } from "viem";
import { b20Assets, findB20Asset } from "../lib/b20/assets";
import { scanB20, transferEvent } from "../lib/b20/evidence";
import { identityRegistry, identityRegistryAbi } from "../lib/identity/registry";
import {
  collectIdentities, matchTransfers, maxIdentities, planRanges, summarizeCoverage, windowSize,
  type DiscoveryRow, type RangeData, type Snapshot, type TransferObservation,
} from "../lib/discovery/model";

const registered = parseAbiItem("event Registered(uint256 indexed agentId, string agentURI, address indexed owner)");
const metadataSet = parseAbiItem("event MetadataSet(uint256 indexed agentId, string indexed indexedMetadataKey, string metadataKey, bytes metadataValue)");
const pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
const runName = process.env.DISCOVERY_RUN;
if (runName && !/^[a-z0-9][a-z0-9-]{0,39}$/.test(runName)) throw new Error("Invalid DISCOVERY_RUN name.");
const stateDir = runName ? resolve(".agentrail", runName) : resolve(".agentrail");
const checkpoint = resolve(stateDir, "discovery.json");
const snapshot = resolve(stateDir, "discovery-snapshot.json");
const batchSize = 24;

type State = {
  version: 1;
  chainId: 8453;
  registry: Address;
  assets: Address[];
  from: number;
  to: number;
  size: number;
  blockHash: Hash;
  windows: RangeData[];
  resolutions: Record<string, { resolution: DiscoveryRow["resolution"]; wallet: Address | null }>;
  classifications: Record<string, DiscoveryRow["activity"][number]["status"]>;
};

async function save(path: string, data: unknown) {
  await writeFile(path + ".tmp", JSON.stringify(data, null, 2) + "\n");
  await rename(path + ".tmp", path);
}

function numberArg(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[0-9]{1,14}$/.test(value)) throw new Error("Use decimal block numbers and window size.");
  return Number(value);
}

async function run() {
  try {
    process.loadEnvFile(".env.local");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const { baseRpc } = await import("../lib/base/rpc");
  await mkdir(stateDir, { recursive: true });
  const [fromArg, toArg, sizeArg, ...extra] = process.argv.slice(2);
  if (extra.length || ((fromArg === undefined) !== (toArg === undefined))) throw new Error("Usage: npm run discover [FROM TO [WINDOW_SIZE]]");
  const fromRequested = numberArg(fromArg);
  const toRequested = numberArg(toArg);
  const sizeRequested = numberArg(sizeArg);
  const assets = b20Assets.map(asset => asset.address);
  if (await baseRpc.getChainId() !== 8453) throw new Error("The configured RPC is not Base Mainnet.");
  const head = await baseRpc.getBlock({ blockTag: "finalized" });
  if (!head.hash || head.number === null) throw new Error("Finalized Base block unavailable.");
  let state: State | undefined;
  try {
    state = JSON.parse(await readFile(checkpoint, "utf8")) as State;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (state && (state.version !== 1 || state.chainId !== 8453 || state.registry !== identityRegistry ||
      state.assets.join(",") !== assets.join(",") ||
      (fromRequested !== undefined && fromRequested !== state.from) || (toRequested !== undefined && toRequested !== state.to) ||
      (sizeRequested !== undefined && sizeRequested !== state.size))) {
    throw new Error("This checkpoint has different bounds or configuration. Archive it in .agentrail before starting a new scan.");
  }
  if (!state) {
    const to = toRequested ?? Number(head.number);
    const from = fromRequested ?? Math.max(0, to - 9999);
    const size = sizeRequested ?? windowSize;
    if (to > head.number) throw new Error("The end block must be finalized.");
    const windows = planRanges(from, to, size);
    const end = to === Number(head.number) ? head : await baseRpc.getBlock({ blockNumber: BigInt(to) });
    if (!end.hash) throw new Error("End block hash unavailable.");
    state = { version: 1, chainId: 8453, from, to, size, blockHash: end.hash, windows, registry: identityRegistry,
      assets, resolutions: {}, classifications: {} };
    await save(checkpoint, state);
  } else {
    const end = await baseRpc.getBlock({ blockNumber: BigInt(state.to) });
    if (end.hash !== state.blockHash || state.to > head.number) throw new Error("Checkpoint finality could not be verified.");
  }

  let consecutiveFailures = 0;
  scanWindows: for (const window of state.windows) {
    const range = { fromBlock: BigInt(window.from), toBlock: BigInt(window.to), strict: true } as const;
    for (const field of ["registrations", "wallets", "transfers"] as const) {
      if (window[field] !== undefined) continue;
      try {
        if (field === "registrations") {
          const logs = await baseRpc.getLogs({ ...range, address: identityRegistry, event: registered });
          window.registrations = logs.map(log => ({
            id: String(log.args.agentId), source: "registration", hash: log.transactionHash, block: Number(log.blockNumber),
          }));
        } else if (field === "wallets") {
          const logs = await baseRpc.getLogs({ ...range, address: identityRegistry, event: metadataSet, args: { indexedMetadataKey: "agentWallet" } });
          window.wallets = logs.filter(log => log.args.metadataKey === "agentWallet").map(log => ({
            id: String(log.args.agentId), source: "wallet", hash: log.transactionHash, block: Number(log.blockNumber),
          }));
        } else {
          const logs = await baseRpc.getLogs({ ...range, address: assets, event: transferEvent });
          window.transfers = logs.flatMap(log => {
            const asset = findB20Asset(log.address);
            return asset ? [{ from: log.args.from, to: log.args.to, asset: asset.symbol, hash: log.transactionHash,
              block: Number(log.blockNumber), index: log.logIndex }] : [];
          });
        }
      } catch (error) {
        const status = (error as { status?: number }).status;
        console.log(`Gap ${window.from}–${window.to} ${field}${status ? ` (HTTP ${status})` : ""}`);
        if (++consecutiveFailures >= 4) {
          console.log("Paused log scanning after four successive RPC errors. Resume using the same checkpoint.");
          break scanWindows;
        }
        await pause(1250);
        continue;
      }
      consecutiveFailures = 0;
      await save(checkpoint, state);
      await pause(180);
    }
  }

  const all = collectIdentities(state.windows);
  const ids = all.slice(0, maxIdentities);
  const unresolved = ids.filter(({ id }) => !state.resolutions[id] || state.resolutions[id].resolution === "unavailable");
  for (let offset = 0; offset < unresolved.length; offset += batchSize) {
    const candidates = unresolved.slice(offset, offset + batchSize);
    try {
      const calls = candidates.flatMap(event => (["ownerOf", "getAgentWallet"] as const).map(functionName => ({
        address: identityRegistry as Address, abi: identityRegistryAbi, functionName, args: [BigInt(event.id)] as const,
      })));
      const results = await baseRpc.multicall({ contracts: calls, blockNumber: BigInt(state.to) });
      for (const [i, { id }] of candidates.entries()) {
        const [owner, wallet] = results.slice(i * 2, i * 2 + 2);
        // A failed batched read is inconclusive, including a possible nonexistent token.
        state.resolutions[id] = owner.status !== "success" || typeof owner.result !== "string" || !isAddress(owner.result) || owner.result === zeroAddress ||
          wallet.status !== "success" || typeof wallet.result !== "string" || !isAddress(wallet.result)
          ? { resolution: "unavailable", wallet: null } : wallet.result === zeroAddress
            ? { resolution: "unset", wallet: null } : { resolution: "registered", wallet: wallet.result };
      }
      await save(checkpoint, state);
      await pause(180);
    } catch {
      console.log(`Unresolved identity batch at index ${offset}`);
      await pause(1250);
    }
  }

  const wallets = ids.flatMap(({ id }) => state.resolutions[id]?.wallet ?? []);
  const { matches, transferLogs } = matchTransfers(state.windows, wallets);
  const rows: DiscoveryRow[] = [];
  let remaining = 48;
  const attempted = new Set<string>();
  for (const event of ids) {
    const { wallet, resolution } = state.resolutions[event.id] ?? { wallet: null, resolution: "unavailable" };
    const unique = new Map<Hash, TransferObservation>();
    if (wallet) {
      for (const observation of matches.get(wallet.toLowerCase())?.values() ?? []) unique.set(observation.hash, observation);
    }
    const activity: DiscoveryRow["activity"] = [];
    const walletAddress = wallet?.toLowerCase();
    for (const observation of [...unique.values()].sort((a, b) => b.block - a.block || b.index - a.index)) {
      const key = `${walletAddress}:${observation.hash}`;
      let kind = state.classifications[key] ?? "unclassified";
      if (wallet && !attempted.has(key) && state.classifications[key] === undefined && remaining > 0) {
        attempted.add(key);
        remaining--;
        const block = String(observation.block);
        const result = await scanB20(baseRpc, wallet, { from: block, to: block });
        const evidence = result.status === "ok" ? result.rows.filter(row => row.hash === observation.hash) : [];
        if (evidence.length) {
          kind = evidence.every(row => row.confirmed && row.classification.kind === evidence[0].classification.kind)
            ? evidence[0].classification.kind : "unclassified";
          if (evidence.every(row => row.confirmed && !row.classification.reason.includes("unavailable from Base RPC"))) {
            state.classifications[key] = kind;
            await save(checkpoint, state);
          }
        }
        await pause(180);
      }
      activity.push({ asset: observation.asset, hash: observation.hash, block: observation.block, status: kind });
    }
    rows.push({ id: event.id, event, wallet, resolution, activity });
  }

  const output: Snapshot = {
    chainId: 8453, from: state.from, to: state.to, blockHash: state.blockHash, observedAt: new Date().toISOString(),
    ...summarizeCoverage(state.windows), transferLogs, allDiscovered: all.length, rows,
  };
  await save(snapshot, output);
  console.log(JSON.stringify({ from: output.from, to: output.to, registrationBlocks: output.registrationBlocks,
    walletEventBlocks: output.walletEventBlocks, transferBlocks: output.transferBlocks, transferLogs,
    discovered: all.length, examined: rows.length, resolved: rows.filter(row => row.wallet).length,
    activeWallets: new Set(rows.filter(row => row.activity.length).map(row => row.wallet?.toLowerCase())).size,
    active: rows.filter(row => row.activity.length).map(row => ({ id: row.id, wallet: row.wallet, activity: row.activity })),
  }));
}

run().catch(error => {
  console.error(error instanceof Error && !("shortMessage" in error) ? error.message : "Discovery stopped after a Base RPC error. The checkpoint can be resumed.");
  process.exitCode = 1;
});
