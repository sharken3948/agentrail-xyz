import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, numberToHex, zeroAddress, type Address, type Hash, type Log } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createMemoryStore } from "../lib/storage/atomic";
import { createCopyAuth } from "../lib/copy-trading/auth";
import { parseAllocation } from "../lib/copy-trading/model";
import { createStrategies } from "../lib/copy-trading/strategies";
import { reviewOrder } from "../lib/copy-trading/orders";
import { b20Assets } from "../lib/b20/assets";
import { transferEvent } from "../lib/b20/evidence";
import { aerodromeSlipstream, routerAbi, settlement, swapAbi } from "../lib/b20/venues";
import { identityRegistry } from "../lib/identity/registry";

const owner = privateKeyToAccount(`0x${"a11ce".padStart(64, "0")}`);
const another = privateKeyToAccount(`0x${"b0b".padStart(64, "0")}`);
const origin = "https://agentrail.example";

test("wallet sessions bind the signature to the channel and origin, consume it once and support sign-out", async () => {
  let now = Date.now();
  const auth = createCopyAuth(createMemoryStore(() => now));
  const { nonce, message } = await auth.challenge(owner.address, origin, "agent");
  assert.equal(await auth.verify(nonce, await another.signMessage({ message }), origin, "agent"), null);
  const signature = await owner.signMessage({ message });
  assert.equal(await auth.verify(nonce, signature, origin, "browser"), null);
  assert.equal(await auth.verify(nonce, signature, "https://other.example", "agent"), null);
  const results = await Promise.all([auth.verify(nonce, signature, origin, "agent"), auth.verify(nonce, signature, origin, "agent")]);
  assert.equal(results.filter(Boolean).length, 1);
  const token = results.find(Boolean)!.token;
  assert.equal((await auth.read(token, "agent"))?.wallet, owner.address);
  assert.equal(await auth.read(token, "browser"), null);
  await auth.revoke(token, "agent");
  assert.equal(await auth.read(token, "agent"), null);
  const expired = await auth.challenge(owner.address, origin, "agent");
  now += 300_001;
  assert.equal(await auth.verify(expired.nonce, await owner.signMessage({ message: expired.message }), origin, "agent"), null);
});

test("strategy writes are wallet-bound, revision checked, bounded and have no activation path", async () => {
  const strategies = createStrategies(createMemoryStore());
  assert.equal(parseAllocation("50", "51"), null);
  assert.equal(parseAllocation("1000.01", "0.01"), null);
  const settings = { trader: another.address.toLowerCase(), ...parseAllocation("50", "10.25")! };
  const created = await strategies.change(owner.address, { revision: 0, settings });
  assert.equal(created?.strategy.status, "draft");
  assert.equal(created?.strategy.tradeLimitRaw, "10250000");
  assert.equal(await strategies.read(another.address), null);
  const changes = await Promise.all([
    strategies.change(owner.address, { revision: 1, action: "monitor" }),
    strategies.change(owner.address, { revision: 1, action: "stop" }),
  ]);
  assert.equal(changes.filter(Boolean).length, 1);
  const current = await strategies.read(owner.address);
  assert.equal(await strategies.change(owner.address, { revision: 2, action: "activate" }), null);
  assert.equal(current?.activity.length, 2);
});

test("review caps purchases, drops stale signals and requires a funded position to sell", () => {
  const strategy = { trader: another.address, allocationRaw: "50000000", tradeLimitRaw: "10000000",
    status: "monitoring" as const, revision: 2, updatedAt: 100_000 };
  const trade = { hash: "0xabc", block: 123, logIndex: 1, timestamp: 101, side: "BUY" as const,
    token: b20Assets[0].address, symbol: b20Assets[0].symbol, usdcRaw: "15000000", assetRaw: "5000" };
  const source = { agentId: "1", from: 120, through: 125, blockHash: "0x123" as const,
    checkedAt: 102_000, status: "checked" as const, trades: [trade], positions: [] };
  assert.equal(reviewOrder(strategy, source, 103_000).amount, BigInt(10_000_000));
  assert.match(reviewOrder(strategy, { ...source, trades: [{ ...trade, side: "SELL" }] }, 103_000).reason ?? "", /requires/);
  assert.match(reviewOrder(strategy, source, 3_000_000).reason ?? "", /fresh/);
  assert.match(reviewOrder({ ...strategy, status: "paused" }, source, 103_000).reason ?? "", /Check/);
});

test("monitor advances a contiguous finalized window and quarantines a changed anchor", async () => {
  const { copyMonitorWindow, monitorWallet, readMonitor } = await import("../lib/copy-trading/monitor");
  const { traderDirectory } = await import("../lib/copy-trading/traders");
  const store = createMemoryStore();
  let head = BigInt(traderDirectory.through + 900);
  let changed: bigint | undefined;
  const logWindows: { fromBlock: bigint; toBlock: bigint }[] = [];
  const signal = AbortSignal.timeout(5000);
  const client = {
    getChainId: async () => 8453,
    getBlock: async ({ blockNumber }: { blockNumber?: bigint }) => {
      const number = blockNumber ?? head;
      return { number, hash: numberToHex(number === changed ? number + BigInt(1) : number, { size: 32 }) };
    },
    getLogs: async (range: { fromBlock: bigint; toBlock: bigint }) => { logWindows.push(range); return []; },
    readContract: async () => owner.address,
    multicall: async () => { throw new Error("Unavailable"); },
  };
  const rpc = client as unknown as ReturnType<typeof import("../lib/base/rpc").createBaseRpc>;
  const wrongReader = { ...rpc, getBlock: async () => ({ hash: "0xdead" }) } as unknown as typeof rpc;
  assert.equal((await monitorWallet(store, owner.address, "1", rpc, signal, wrongReader)).status, "unavailable");
  assert.equal(await readMonitor(store, owner.address), null);
  const first = await monitorWallet(store, owner.address, "1", rpc, signal);
  assert.equal(first.status, "checked");
  assert.equal((await readMonitor(store, owner.address))?.from, traderDirectory.through + 1);
  logWindows.length = 0;
  head += BigInt(4650);
  const second = await monitorWallet(store, owner.address, "1", rpc, signal);
  assert.equal(second.status, "checked");
  assert.equal((await readMonitor(store, owner.address))?.through, Number(head));
  assert.equal(logWindows.length, 7);
  assert(logWindows.every(({ fromBlock, toBlock }) => toBlock - fromBlock + BigInt(1) === BigInt(4650)));
  const verified = await readMonitor(store, owner.address);
  logWindows.length = 0;
  head -= BigInt(390);
  assert.deepEqual(await monitorWallet(store, owner.address, "1", rpc, signal), { status: "unavailable" });
  assert.deepEqual(await readMonitor(store, owner.address), verified);
  assert.equal(logWindows.length, 0);
  head += BigInt(390);
  head += BigInt(copyMonitorWindow + 100);
  const catchup = await monitorWallet(store, owner.address, "1", rpc, signal);
  assert.equal(catchup.status, "catching-up");
  changed = head - BigInt(100);
  assert.equal((await monitorWallet(store, owner.address, "1", rpc, signal)).status, "gap");
  assert.equal((await readMonitor(store, owner.address))?.through, Number(changed));
});

test("the dedicated finalized RPC must agree with the Base read RPC at the reported height", async () => {
  const { withVerifiedFinality } = await import("../lib/copy-trading/monitor");
  type Rpc = Parameters<typeof withVerifiedFinality>[0];
  const finalized = { number: BigInt(110), hash: numberToHex(110, { size: 32 }), timestamp: BigInt(220) };
  const latest = { number: BigInt(120), hash: numberToHex(120, { size: 32 }), timestamp: BigInt(240) };
  let canonical = finalized;
  let chain = 8453;
  const requests: string[] = [];
  const reads = {
    getBlock: async ({ blockNumber, blockTag }: { blockNumber?: bigint; blockTag?: string } = {}) => {
      assert.notEqual(blockTag, "finalized");
      requests.push(blockNumber?.toString() ?? blockTag ?? "latest");
      return blockNumber === finalized.number ? canonical : latest;
    },
  } as unknown as Rpc;
  const provider = {
    getChainId: async () => chain,
    getBlock: async ({ blockTag }: { blockTag?: string }) => {
      assert.equal(blockTag, "finalized");
      return finalized;
    },
  } as unknown as Rpc;
  const rpc = withVerifiedFinality(reads, provider);
  assert.deepEqual(await rpc.getBlock(), latest);
  assert.deepEqual(await rpc.getBlock({ blockTag: "finalized" }), finalized);
  assert.deepEqual(requests, ["latest", "110"]);
  canonical = { ...finalized, hash: latest.hash };
  await assert.rejects(rpc.getBlock({ blockTag: "finalized" }), /differs between/);
  chain = 1;
  await assert.rejects(rpc.getBlock({ blockTag: "finalized" }), /Base Mainnet/);
});

type MonitorWallet = typeof import("../lib/copy-trading/monitor").monitorWallet;
// A registered NVDAc trader with one BUY at registration + 1 and one SELL at registration + 2.
async function swapMonitorFixture() {
  const { traderDirectory } = await import("../lib/copy-trading/traders");
  const wallet = owner.address;
  const pool = "0x0000000000000000000000000000000000000033";
  const token = b20Assets.find(asset => asset.symbol === "NVDAc")!.address;
  const { router, factory } = aerodromeSlipstream[2];
  const registrationBlock = BigInt(traderDirectory.through + 100);
  const blockHash = (block: bigint) => numberToHex(block, { size: 32 });
  const registrationHash = blockHash(registrationBlock);
  const one = BigInt(1);
  const cash = BigInt(1_000_000);
  const shares = BigInt(600_000);
  const store = createMemoryStore();
  let head = registrationBlock;
  // Blocks the finalized tag trails the latest head by (0 keeps the two equal, as in finalized-mode tests).
  let finalizedLag = BigInt(0);
  // Milliseconds between blocks for timestamps (1 s keeps the original fixture times).
  let blockMs = 1000;
  let registeredWallet = another.address;
  let registrationReads = 0;
  const scanStarts: bigint[] = [];
  const swaps = [true, false].map((buy, index) => {
    const blockNumber = registrationBlock + BigInt(index + 1);
    const hash = blockHash(BigInt(index + 10));
    const coordinates = { blockNumber, blockHash: blockHash(blockNumber), transactionHash: hash, transactionIndex: 0, removed: false };
    const tokenIn = buy ? settlement.address : token;
    const tokenOut = buy ? token : settlement.address;
    const amountIn = buy ? cash : shares;
    const amountOut = buy ? shares : cash;
    const transfer = (address: Address, from: Address, to: Address, value: bigint, logIndex: number): Log => ({
      ...coordinates, address, logIndex, data: encodeAbiParameters([{ type: "uint256" }], [value]),
      topics: encodeEventTopics({ abi: [transferEvent], eventName: "Transfer", args: { from, to } }) as Log["topics"],
    });
    const logs: Log[] = [transfer(tokenIn, wallet, pool, amountIn, 1), transfer(tokenOut, pool, wallet, amountOut, 2), {
      ...coordinates, address: pool, logIndex: 3,
      topics: encodeEventTopics({ abi: swapAbi, eventName: "Swap", args: { sender: router, recipient: wallet } }) as Log["topics"],
      data: encodeAbiParameters([
        { type: "int256" }, { type: "int256" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" },
      ], [buy ? cash : -cash, buy ? -shares : shares, one, one, 0]),
    }];
    const input = encodeFunctionData({ abi: routerAbi, functionName: "exactInputSingle", args: [{
      tokenIn, tokenOut, amountIn, amountOutMinimum: amountOut, tickSpacing: 10,
      recipient: wallet, deadline: BigInt(1_800_000_100), sqrtPriceLimitX96: BigInt(0),
    }] });
    return { tx: { ...coordinates, hash, from: wallet, to: router, value: BigInt(0), input },
      receipt: { ...coordinates, from: wallet, to: router, status: "success", logs },
      transfer: logs[buy ? 1 : 0] };
  });
  const rpc = {
    getChainId: async () => 8453,
    getBlock: async ({ blockNumber, blockTag }: { blockNumber?: bigint; blockTag?: string }) => {
      const number = blockNumber ?? (blockTag === "finalized" ? head - finalizedLag : head);
      return { number, hash: blockHash(number),
        timestamp: BigInt(1_800_000_000 + Math.floor(Number(number - registrationBlock) * blockMs / 1000)) };
    },
    getLogs: async ({ address, blockHash: hash, fromBlock, toBlock, args }: {
      address: Address | Address[]; blockHash?: Hash; fromBlock: bigint; toBlock: bigint;
      args?: { agentId?: bigint; from?: Address; to?: Address };
    }) => {
      if (hash) {
        registrationReads++;
        assert.equal(address, identityRegistry);
        assert.equal(args?.agentId, one);
        return hash === registrationHash ? [{ address, blockHash: hash, blockNumber: registrationBlock,
          removed: false, args: { agentId: one } }] : [];
      }
      if (!Array.isArray(address)) return [];
      scanStarts.push(fromBlock);
      if (!address.includes(token)) return [];
      return swaps.map(swap => swap.transfer).filter(log =>
        log.blockNumber! >= fromBlock && log.blockNumber! <= toBlock && log.logIndex === (args?.from ? 1 : 2));
    },
    readContract: async ({ functionName, blockHash: hash, requireCanonical }: {
      functionName: string; blockHash: Hash; requireCanonical: boolean;
    }) => {
      assert.equal(requireCanonical, true);
      if (functionName === "getAgentWallet") return BigInt(hash) < registrationBlock ? zeroAddress :
        hash === registrationHash ? registeredWallet : wallet;
      if (functionName === "getPool") return pool;
      if (functionName === "decimals") return 8;
      assert.equal(functionName, "multiplier");
      return BigInt("1000000000000000000");
    },
    getTransaction: async ({ hash }: { hash: Hash }) => swaps.find(swap => swap.tx.hash === hash)!.tx,
    getTransactionReceipt: async ({ hash }: { hash: Hash }) => swaps.find(swap => swap.tx.hash === hash)!.receipt,
    multicall: async () => { throw new Error("Unavailable"); },
  } as unknown as Parameters<MonitorWallet>[3];
  return { rpc, store, wallet, swaps, registrationBlock, scanStarts, registration: () => registrationReads,
    setHead: (next: bigint) => { head = next; }, getHead: () => head, setFinalizedLag: (lag: bigint) => { finalizedLag = lag; },
    setBlockMs: (ms: number) => { blockMs = ms; },
    setRegisteredWallet: (next: Address) => { registeredWallet = next; } };
}

test("monitor verifies a finalized registration checkpoint and detects the next NVDAc BUY and SELL", async () => {
  const { monitorWallet, readMonitor } = await import("../lib/copy-trading/monitor");
  const fx = await swapMonitorFixture();
  const { rpc, store, wallet, registrationBlock, scanStarts } = fx;
  const one = BigInt(1);
  const registrationHash = numberToHex(registrationBlock, { size: 32 });
  const check = (block?: bigint) => monitorWallet(store, wallet, "1", rpc, new AbortController().signal, undefined, block);

  assert.equal((await check(registrationBlock + one)).status, "invalid-registration");
  assert.equal(fx.registration(), 0);
  assert.equal((await check(registrationBlock - one)).status, "invalid-registration");
  assert.equal((await check(registrationBlock)).status, "identity-changed");
  assert.equal(await readMonitor(store, wallet), null);
  assert.deepEqual(scanStarts, []);

  fx.setRegisteredWallet(wallet);
  assert.equal((await check(registrationBlock)).status, "checked");
  const checkpoint = await readMonitor(store, wallet);
  assert.equal(checkpoint?.through, Number(registrationBlock));
  assert.equal(checkpoint?.from, Number(registrationBlock + one));
  assert.equal(checkpoint?.blockHash, registrationHash);
  assert.deepEqual(scanStarts, []);

  fx.setHead(fx.getHead() + BigInt(2));
  assert.equal((await check(registrationBlock - one)).status, "checked");
  assert.equal(fx.registration(), 3);
  assert.deepEqual(scanStarts, Array(4).fill(registrationBlock + one));
  const scanned = await readMonitor(store, wallet);
  assert.equal(scanned?.through, Number(fx.getHead()));
  assert.deepEqual(scanned?.trades.map(trade => [trade.symbol, trade.side]), [["NVDAc", "SELL"], ["NVDAc", "BUY"]]);
  assert.equal((await check()).status, "unchanged");
  assert.deepEqual(await readMonitor(store, wallet), scanned);
});

test("Preview copy storage is restricted to the configured Supabase staging reference", async () => {
  const { copyPreviewStorageAllowed } = await import("../lib/storage/deployment");
  const staging = "abcdefghijklmnopqrst";
  const config = { kind: "hosted", database: { namespace: "staging-copy", url:
    "postgresql://agentrail_runtime." + staging + ":test@aws-0-example.pooler.supabase.com:6543/postgres" } } as
      Parameters<typeof copyPreviewStorageAllowed>[0];
  assert.equal(copyPreviewStorageAllowed(config, { VERCEL_ENV: "preview", AGENTRAIL_STAGING_SUPABASE_REF: staging }), true);
  assert.equal(copyPreviewStorageAllowed(config, { VERCEL_ENV: "preview" }), false);
  assert.equal(copyPreviewStorageAllowed(config, { VERCEL_ENV: "preview", AGENTRAIL_STAGING_SUPABASE_REF: staging,
    AGENTRAIL_PRODUCTION_SUPABASE_REF: staging }), false);
});

async function withFinality<T>(level: string | undefined, run: () => Promise<T> | T) {
  const previous = process.env.AGENTRAIL_FINALITY_LEVEL;
  if (level === undefined) delete process.env.AGENTRAIL_FINALITY_LEVEL; else process.env.AGENTRAIL_FINALITY_LEVEL = level;
  try { return await run(); } finally {
    if (previous === undefined) delete process.env.AGENTRAIL_FINALITY_LEVEL; else process.env.AGENTRAIL_FINALITY_LEVEL = previous;
  }
}

test("latest mode: the real monitor path advances past the finalized head and detects the BUY and SELL", async () => {
  const { latestSafetyLagBlocks, latestSafetyLagSeconds, monitorWallet, readMonitor } = await import("../lib/copy-trading/monitor");
  assert.equal(latestSafetyLagSeconds, 3);
  // The lag follows the block rate: 3 s is 15 blocks at 0.2 s, 3 blocks at 1 s, 2 blocks at 2 s.
  assert.equal(latestSafetyLagBlocks(20), 15);
  assert.equal(latestSafetyLagBlocks(100), 3);
  assert.equal(latestSafetyLagBlocks(200), 2);
  assert.equal(latestSafetyLagBlocks(0), 300);
  assert.equal(latestSafetyLagBlocks(100_000), 1);
  for (const [blockMs, expectedLag] of [[1000, 3], [200, 15]] as const) {
    const fx = await swapMonitorFixture();
    const { rpc, store, wallet, registrationBlock } = fx;
    fx.setBlockMs(blockMs);
    const lag = BigInt(expectedLag);
    const at = (offset: number) => registrationBlock + BigInt(offset);
    const check = (block?: bigint) => monitorWallet(store, wallet, "1", rpc, new AbortController().signal, undefined, block);
    fx.setRegisteredWallet(wallet);
    assert.equal((await check(registrationBlock)).status, "checked");
    // Both trades (registration + 1 and + 2) are newer than the finalized head, which trails latest by a lot.
    fx.setHead(at(2) + lag + BigInt(200));
    fx.setFinalizedLag(BigInt(202) + lag);

    await withFinality(undefined, async () => {
      // Finalized mode (default) cannot see them yet and leaves the checkpoint where it is.
      assert.equal((await check()).status, "unchanged");
      assert.equal((await readMonitor(store, wallet))?.through, Number(registrationBlock));
    });
    await withFinality("latest", async () => {
      // Safety lag: with latest at registration + 1 + lag the monitor stops at + 1 and sees only the BUY.
      fx.setHead(at(1) + lag);
      fx.setFinalizedLag(BigInt(1) + lag);
      assert.equal((await check()).status, "checked");
      let scanned = await readMonitor(store, wallet);
      assert.equal(scanned?.through, Number(at(1)), blockMs + " ms blocks");
      assert.deepEqual(scanned?.trades.map(trade => trade.side), ["BUY"]);
      // One block later the SELL block is latest minus the lag and is included.
      fx.setHead(at(2) + lag);
      assert.equal((await check()).status, "checked");
      scanned = await readMonitor(store, wallet);
      assert.equal(scanned?.through, Number(at(2)));
      assert.deepEqual(scanned?.trades.map(trade => [trade.side, trade.block]), [["SELL", Number(at(2))], ["BUY", Number(at(1))]]);
      // Later polls keep moving the checkpoint with latest minus the lag while finalized stays far behind.
      for (const step of [30, 70, 120]) {
        fx.setHead(at(step) + lag);
        fx.setFinalizedLag(BigInt(step) + lag);
        assert.equal((await check()).status, "checked");
        assert.equal((await readMonitor(store, wallet))?.through, Number(at(step)));
      }
      assert.equal((await readMonitor(store, wallet))?.trades.length, 2);
    });
    // Back in finalized mode a finalized head below the checkpoint is a stale read: no change, no gap.
    await withFinality(undefined, async () => {
      const before = await readMonitor(store, wallet);
      assert.deepEqual(await check(), { status: "unavailable" });
      assert.deepEqual(await readMonitor(store, wallet), before);
    });
  }
});

test("the evidence scanner stays finalized by default and only scans to latest when asked", async () => {
  const { scanB20 } = await import("../lib/b20/evidence");
  const tags: string[] = [];
  const client = {
    getBlock: async ({ blockTag }: { blockTag?: string }) => { tags.push(blockTag ?? "number"); return { number: BigInt(blockTag === "latest" ? 120 : 100), hash: null }; },
    getLogs: async () => [],
  } as unknown as Parameters<typeof scanB20>[0];
  const range = { from: "101", to: "110" };
  assert.equal((await scanB20(client, owner.address, range)).status, "invalid");
  assert.equal((await scanB20(client, owner.address, range, { headTag: "latest" })).status, "ok");
  assert.deepEqual(tags, ["finalized", "latest"]);
});
