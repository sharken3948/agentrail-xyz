import "server-only";
import { readFile, rename, writeFile } from "node:fs/promises";
import { createPublicClient, decodeEventLog, http, parseAbi, zeroAddress, type Address, type Hash } from "viem";
import { base } from "viem/chains";
import { b20Assets } from "../lib/b20/assets";
import { dromos, factoryAbi, settlement, slipstream } from "../lib/b20/venues";
import { aggregateParticipants, classifyCode, isRepeat, type Role, type WalletSnapshot } from "../lib/wallets/model";
import { planRanges, type RangeData } from "../lib/discovery/model";

const views = [".agentrail/discovery.json", ".agentrail/earlier/discovery.json"];
const checkpoint = ".agentrail/wallet-addresses.json";
const output = ".agentrail/wallet-snapshot.json";
const cap = 100;
const pause = (ms: number) => new Promise<void>(ready => setTimeout(ready, ms));
type ScanState = { version: 1; chainId: 8453; assets: Address[]; from: number; to: number; size: number; blockHash: Hash; windows: RangeData[] };
type RoleCheckpoint = { key: string; roles: Record<string, Role> };
const urls = {
  slipstream: "https://github.com/aerodrome-finance/slipstream#deployments",
  uniswap: "https://developers.uniswap.org/docs/protocols/v4/deployments",
  nami: "https://docs.nami.fi/reference/contracts",
};
// Samples found in bounded receipt audits of B20 activity. An EntryPoint event
// establishes an account role only when the successful event names that address.
const smartReceipts = [
  { hash: "0xbf1b637c6f68df45c3d772f3076dd7d471714027c9502a52c8bad70b4368f380", entryPoint: "0x4337084d9e255ff0702461cf8895ce9e3b5ff108" },
  { hash: "0x94970b6ac62d716cd92c849079a81840b4334262ec8ecc4fbe6bbd0804c25323", entryPoint: "0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789" },
] as const;
const userOp = parseAbi(["event UserOperationEvent(bytes32 indexed userOpHash,address indexed sender,address indexed paymaster,uint256 nonce,bool success,uint256 actualGasCost,uint256 actualGasUsed)"]);
const lower = (address: string) => address.toLowerCase();

async function save(path: string, value: unknown) {
  await writeFile(path + ".tmp", JSON.stringify(value, null, 2) + "\n");
  await rename(path + ".tmp", path);
}

async function load<T>(path: string) {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function run() {
  try { process.loadEnvFile(".env.local"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const rpc = createPublicClient({
    chain: base,
    transport: http(process.env.BASE_RPC_URL?.trim() || "https://mainnet.base.org", {
      batch: { batchSize: 6, wait: 25 }, timeout: 9000, retryCount: 0,
      fetchOptions: { cache: "no-store", redirect: "error" },
    }),
  });
  if (await rpc.getChainId() !== 8453) throw new Error("Expected Base Mainnet.");
  const head = await rpc.getBlock({ blockTag: "finalized" });
  const sources = (await Promise.all(views.map(path => load<ScanState>(path)))).sort((a, b) => a.from - b.from);
  const expectedAssets = b20Assets.map(a => lower(a.address)).sort().join();
  for (const source of sources) {
    const expected = planRanges(source.from, source.to, source.size);
    if (expected.length !== source.windows.length || expected.some((win, i) => win.from !== source.windows[i].from || win.to !== source.windows[i].to)) {
      throw new Error("Source checkpoint has invalid window coverage.");
    }
    const block = await rpc.getBlock({ blockNumber: BigInt(source.to) });
    if (source.version !== 1 || source.chainId !== 8453 || source.assets.map(lower).sort().join() !== expectedAssets ||
        head.number === null || head.number < source.to || block.hash !== source.blockHash) throw new Error("Source checkpoint failed verification.");
  }
  if (sources.some((source, i) => i > 0 && source.from <= sources[i - 1].to)) throw new Error("Source periods overlap.");
  const periods = sources.map(s => ({
    from: s.from, to: s.to, hash: s.blockHash, expectedBlocks: s.to - s.from + 1,
    returnedBlocks: s.windows.reduce((n, win) => n + (win.transfers ? win.to - win.from + 1 : 0), 0),
  }));
  const { rows, transactionHashes } = aggregateParticipants(sources.map(s => s.windows.flatMap(w => w.transfers ?? [])));
  const tip = sources[sources.length - 1];
  const blockNumber = BigInt(tip.to);
  const key = sources.map(s => s.blockHash).join(":");
  let state: RoleCheckpoint;
  try { state = await load<RoleCheckpoint>(checkpoint); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    state = { key, roles: {} };
  }
  if (state.key !== key) throw new Error("Wallet catalog checkpoint belongs to different source ranges.");

  const known = new Map<string, Role>();
  for (const { router } of slipstream) known.set(lower(router), { kind: "router", basis: "Official Aerodrome Slipstream router deployment.", href: urls.slipstream });
  known.set(lower(dromos.router), { kind: "router", basis: "Verified Dromos Slipstream router on Base.", href: `https://basescan.org/address/${dromos.router}#code` });
  known.set("0xdb5f3b86f2ce75a8b2ad0120c01193cada30f4c8", { kind: "router", basis: "Official Nami SwapRouter deployment.", href: urls.nami });
  known.set("0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae", { kind: "router", basis: "Official LI.FI Diamond deployment on Base.", href: "https://github.com/lifinance/contracts/blob/main/deployments/base.json" });
  known.set("0x498581ff718922c3f8e6a244956af099b2652b2b", { kind: "known-contract", basis: "Official Uniswap v4 PoolManager. This singleton manages multiple pools.", href: urls.uniswap });
  const specs = [
    { name: "Aerodrome Slipstream Gauge V3", address: slipstream[2].factory, abi: factoryAbi, method: "getPool", args: [1, 10, 50, 100, 200, 500, 2000] },
    { name: "Aerodrome Classic", address: "0x420DD381b31aEf6683db6B902084cB0FFECe40Da", abi: parseAbi(["function getPool(address,address,bool) view returns(address)"]), method: "getPool", args: [false, true] },
    { name: "Uniswap v3", address: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD", abi: parseAbi(["function getPool(address,address,uint24) view returns(address)"]), method: "getPool", args: [100,500,3000,10000] },
    { name: "Nami Algebra", address: "0xf4502A98A15e82D66d28D2381E2F3A407ea45b83", abi: parseAbi(["function poolByPair(address,address) view returns(address)"]), method: "poolByPair", args: [null] },
  ] as const;
  for (const spec of specs) {
    try {
      const calls = b20Assets.flatMap(asset => spec.args.map(parameter => ({ address: spec.address, abi: spec.abi,
        functionName: spec.method, args: [asset.address, settlement.address, ...(parameter === null ? [] : [parameter])], symbol: asset.symbol })));
      const results = await rpc.multicall({ contracts: calls, blockNumber });
      for (const [index, result] of results.entries()) {
        if (result.status === "success" && typeof result.result === "string" && result.result !== zeroAddress) {
          known.set(lower(result.result), { kind: "pool", basis: `${spec.name} factory returned the ${calls[index].symbol}/USDC pool.`,
            href: `https://basescan.org/address/${spec.address}#readContract`, block: tip.to });
        }
      }
      await pause(230);
    } catch { console.log(`Pool mappings unavailable for ${spec.name}`); }
  }
  for (const { hash, entryPoint } of smartReceipts) try {
    const receipt = await rpc.getTransactionReceipt({ hash });
    if (receipt.status === "success") for (const log of receipt.logs) {
      if (lower(log.address) !== entryPoint) continue;
      try {
        const { args } = decodeEventLog({ abi: userOp, data: log.data, topics: log.topics });
        if (args.success) known.set(lower(args.sender), { kind: "smart-account", basis: "Successful ERC-4337 EntryPoint UserOperationEvent identifies this account.",
          href: `https://basescan.org/tx/${hash}#eventlog`, block: Number(receipt.blockNumber) });
      } catch { /* Other EntryPoint events do not establish an account role. */ }
    }
  } catch { console.log("Smart-account receipt unavailable."); }

  const repeat = rows.filter(isRepeat);
  let failures = 0;
  const candidates = repeat.filter(row => !known.has(lower(row.address))).slice(0, cap);
  for (let index = 0; index < candidates.length; index += 6) {
    const batch = candidates.slice(index, index + 6).filter(row => !state.roles[lower(row.address)]);
    const results = await Promise.allSettled(batch.map(async row => {
      const bytecode = await rpc.getCode({ address: row.address, blockNumber });
      let senderHash: Hash | undefined;
      if (!bytecode || bytecode === "0x") {
        const examples = await Promise.allSettled(row.examples.map(e => rpc.getTransaction({ hash: e.hash })));
        for (const result of examples) {
          if (result.status !== "fulfilled") continue;
          const tx = result.value;
          if (lower(tx.from) === lower(row.address) && row.examples.some(example => example.hash === tx.hash && BigInt(example.block) === tx.blockNumber)) {
            senderHash = tx.hash;
            break;
          }
        }
      }
      const role = classifyCode(bytecode, !!senderHash, tip.to);
      if (senderHash) role.href = `https://basescan.org/tx/${senderHash}`;
      return role;
    }));
    results.forEach((r, i) => { if (r.status === "fulfilled") state.roles[lower(batch[i].address)] = r.value; });
    await save(checkpoint, state);
    if (results.length && results.every(r => r.status === "rejected")) {
      if (++failures >= 3) { console.log("Paused after repeated provider errors. Resume with the same command."); break; }
      await pause(1500);
    } else {
      failures = 0;
      await pause(260);
    }
  }

  const snapshot: WalletSnapshot = { observedAt: new Date().toISOString(), periods, participants: rows.length, repeatParticipants: repeat.length,
    transactionHashes, rows: rows.map(row => ({ ...row, role: known.get(lower(row.address)) ?? state.roles[lower(row.address)] ??
      { kind: "unreviewed", basis: "No supported role evidence was collected for this address." } })) };
  await save(output, snapshot);
  const summary = (list: WalletSnapshot["rows"]) => Object.fromEntries([...new Set(list.map(row => row.role.kind))].map(kind => [kind, list.filter(row => row.role.kind === kind).length]));
  console.log(JSON.stringify({ participants: rows.length, repeats: repeat.length, transactionHashes,
    roles: summary(snapshot.rows), repeatRoles: summary(snapshot.rows.filter(isRepeat)),
    wallets: snapshot.rows.filter(row => ["ordinary","delegated","smart-account"].includes(row.role.kind)).slice(0,12) }));
}

run().catch(() => { console.error("Wallet discovery stopped. Check the source checkpoints and configured Base RPC."); process.exitCode = 1; });
