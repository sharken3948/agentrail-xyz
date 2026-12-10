import assert from "node:assert/strict";
import test from "node:test";
import { decodeFunctionData, encodeFunctionData, erc20Abi, getAddress, maxUint256, numberToHex, zeroAddress } from "viem";
import { dromos, routerAbi, settlement } from "../lib/b20/venues";
import { quoteCopyExecution } from "../lib/performance/copy-execution";
import { allocateCopyBudget, limitCopyAmount, parseUsdcBudget } from "../lib/performance/copy-plan";
import { newlyAvailableTrades, type FollowedTrade } from "../lib/performance/follow-list";

const token = getAddress("0xb20000000000000000000078ee7ce2fe4908108c");
const agent = getAddress("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
const follower = getAddress("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
const pool = getAddress("0xcccccccccccccccccccccccccccccccccccccccc");
const block = BigInt(100);
const time = 1_800_000_000;
const price = BigInt(10_000);
const rawUsdc = BigInt(12_345_678);
const expectedToken = BigInt(25_000);
const hash = "0x" + "a".repeat(64);

function setup({ balance = maxUint256, allowance = maxUint256, eth = BigInt(10_000_000),
  sourceBalance = maxUint256, wrongPool = false, reorg = false, wrongChain = false, highImpact = false,
  failSwap = false, failApproval = false } = {}) {
  const calls: { functionName: string; args?: readonly unknown[]; account?: string; blockNumber?: bigint }[] = [];
  const client = {
    getChainId: async () => wrongChain ? 1 : 8453,
    getBlock: async (args: { blockNumber?: bigint }) => ({ number: block, timestamp: BigInt(time),
      hash: args.blockNumber && reorg ? "0x" + "b".repeat(64) : hash }),
    getBalance: async () => eth,
    call: async () => ({ data: numberToHex(100, { size: 32 }) }),
    estimateGas: async () => BigInt(100_000),
    estimateFeesPerGas: async () => ({ maxFeePerGas: BigInt(2), maxPriorityFeePerGas: BigInt(1) }),
    async readContract(args: typeof calls[number] & { address: string }) {
      calls.push(args);
      switch (args.functionName) {
        case "tickSpacings": return [50];
        case "tickSpacing": return wrongPool ? 200 : 50;
        case "getPool": return args.address === dromos.factory ? pool : zeroAddress;
        case "decimals": return 18;
        case "balanceOf": return args.args?.[0] === agent ? sourceBalance : balance;
        case "allowance": return allowance;
        case "liquidity": return BigInt(50_000);
        case "slot0": return [price, 0, 0, 0, 0, true];
        case "token0": return settlement.address;
        case "token1": return token;
        case "factory": return dromos.factory;
        case "factoryRegistry": return "0x7b2a2c12dc5ea2a31455952a05031c3e4bb28f3e";
        default: throw new Error("Unexpected RPC method");
      }
    },
    async simulateContract(args: typeof calls[number]) {
      calls.push(args);
      switch (args.functionName) {
        case "quoteExactInputSingleV3":
        case "quoteExactOutputSingleV3": {
          const buy = args.args?.[1] === settlement.address;
          const movement = BigInt(highImpact ? 900 : 10);
          return { result: [expectedToken, buy ? price - movement : price + movement, 0] };
        }
        case "exactInputSingle":
        case "exactOutputSingle":
          if (failSwap) throw new Error("Router reverted");
          return { result: expectedToken };
        case "approve": return { result: !failApproval };
        default: throw new Error("Unexpected simulation");
      }
    },
  };
  return { calls, client: client as unknown as Parameters<typeof quoteCopyExecution>[0] };
}

test("custom amounts preserve USDC precision and proportional BUY/SELL sizing never exceeds total budget", () => {
  assert.equal(parseUsdcBudget(" 0.000001 "), BigInt(1));
  assert.equal(parseUsdcBudget("12.345678"), rawUsdc);
  assert.equal(parseUsdcBudget(".5"), BigInt(500_000));
  assert.equal(parseUsdcBudget("25."), BigInt(25_000_000));
  for (const bad of ["0", "-1", "1e2", "1.1234567", "NaN", "9".repeat(79)]) assert.equal(parseUsdcBudget(bad), null);
  assert.deepEqual(allocateCopyBudget([{ side: "BUY", settledUsdcRaw: "4" }, { side: "SELL", settledUsdcRaw: "2" }],
    BigInt(100)).map(row => row.allocatedRaw), ["66", "33"]);
  assert.equal(limitCopyAmount(BigInt(1), false), BigInt(1));
  assert.equal(limitCopyAmount(BigInt(1), true), BigInt(1));
});

test("new evidence is detected by hash even when a trade was published for an older block", () => {
  const old = { wallet: agent, hash, block: 100 } as FollowedTrade;
  const fresh = { ...old, hash: "0x" + "b".repeat(64), block: 90 };
  assert.deepEqual(newlyAvailableTrades({ wallet: agent, baseline: [old.hash] }, { wallet: agent, trades: [old, fresh] }), [fresh]);
});

test("BUY uses exact USDC input and SELL uses exact USDC output with a follower-specific token limit", async () => {
  for (const sell of [false, true]) {
    const { client, calls } = setup();
    const result = await quoteCopyExecution(client, token, rawUsdc, sell, follower, sell ? null : agent, () => time);
    assert("quote" in result);
    const { quote } = result;
    assert.equal(quote.usdcRaw, String(rawUsdc));
    assert.equal(quote.blockHash, hash);
    assert.equal(quote.blockTimestamp, time);
    assert.equal(quote.inRangeLiquidityRaw, "50000");
    assert.equal(quote.simulation, "swap-simulated");
    assert.equal(quote.impactBps, 21 - Number(!sell));
    assert.equal(quote.action?.kind, "swap");
    const tx = quote.action.transaction;
    assert.equal(tx.from, follower);
    assert.equal(tx.to, dromos.router);
    assert.equal(tx.value, "0x0");
    const decoded = decodeFunctionData({ abi: routerAbi, data: tx.data });
    assert.equal(decoded.args[0].recipient, follower);
    assert.equal(decoded.args[0].deadline, BigInt(time + 60));
    if (sell) {
      assert.equal(decoded.functionName, "exactOutputSingle");
      assert.equal(decoded.args[0].amountOut, rawUsdc);
      assert.equal(decoded.args[0].amountInMaximum, BigInt(25_250));
    } else {
      assert.equal(decoded.functionName, "exactInputSingle");
      assert.equal(decoded.args[0].amountIn, rawUsdc);
      assert.equal(decoded.args[0].amountOutMinimum, BigInt(24_750));
    }
    assert(calls.some(call => call.functionName === decoded.functionName && call.account === follower && call.blockNumber === block));
    assert(calls.some(call => call.functionName.startsWith("quoteExact") && call.args?.[2] === rawUsdc));
  }
});

test("wallet balance, gas, allowance, simulation, freshness and route integrity gate execution", async () => {
  const run = async (options?: Parameters<typeof setup>[0], sell = false, wallet: typeof follower | null = follower) =>
    quoteCopyExecution(setup(options).client, token, rawUsdc, sell, wallet, sell ? null : agent, () => time);
  for (const options of [{ wrongPool: true }, { reorg: true }, { highImpact: true }, { wrongChain: true }, { sourceBalance: BigInt(0) }]) {
    assert("error" in await run(options));
  }
  for (const options of [{ balance: BigInt(0) }, { eth: BigInt(100) }, { failSwap: true },
    { allowance: BigInt(0), failApproval: true }]) {
    const result = await run(options);
    assert("quote" in result);
    assert.equal(result.quote.action, undefined);
  }
  const sell = await run({ balance: expectedToken }, true);
  assert("quote" in sell);
  assert.match(sell.quote.readiness, /Your wallet lacks/);
  assert.equal(sell.quote.action, undefined);
  const publicQuote = await run({}, false, null);
  assert("quote" in publicQuote);
  assert.equal(publicQuote.quote.action, undefined);
  assert.equal(publicQuote.quote.simulation, "not-requested");
  const approval = await run({ allowance: BigInt(0) });
  assert("quote" in approval);
  assert.equal(approval.quote.action?.kind, "approve");
  assert.equal(approval.quote.simulation, "approval-simulated");
  assert.equal(approval.quote.action.transaction.to, settlement.address);
  const decoded = decodeFunctionData({ abi: erc20Abi, data: approval.quote.action.transaction.data });
  assert.equal(decoded.functionName, "approve");
  assert.deepEqual(decoded.args, [dromos.router, rawUsdc]);
});

test("Aerodrome-only review cannot fall back to a Dromos pool", async () => {
  const { client, calls } = setup();
  assert.deepEqual(await quoteCopyExecution(client, token, rawUsdc, false, null, null, () => time, "aerodrome"), {
    code: "unsupported-route", error: "This token has no direct USDC pool on the supported factories.",
  });
  assert.equal(calls.some(call => call.functionName === "factoryRegistry"), false);
});

test("browser independently reconstructs the reviewed BUY approval and BUY/SELL swap calldata", async () => {
  const { reviewedCopyTransaction } = await import("../lib/performance/copy-review");
  for (const sell of [false, true]) {
    const { client } = setup();
    const result = await quoteCopyExecution(client, token, rawUsdc, sell, follower, sell ? null : agent, () => time);
    assert("quote" in result && result.quote.action);
    const { quote } = result;
    const order = { wallet: agent, token, side: quote.side, amountRaw: String(rawUsdc) };
    assert.equal(reviewedCopyTransaction(order, quote, follower, time * 1000), quote.action!.transaction);
    assert.equal(reviewedCopyTransaction({ ...order, amountRaw: "1" }, quote, follower, time * 1000), null);
    assert.equal(reviewedCopyTransaction({ ...order, side: sell ? "BUY" : "SELL" }, quote, follower, time * 1000), null);
    assert.equal(reviewedCopyTransaction(order, quote, agent, time * 1000), null);
    assert.equal(reviewedCopyTransaction(order, quote, follower, (time + 60) * 1000), null);
    assert.equal(reviewedCopyTransaction(order, { ...quote, impactBps: 501 }, follower, time * 1000), null);
    const old = quote.action!;
    const decoded = decodeFunctionData({ abi: routerAbi, data: old.transaction.data });
    const data = decoded.functionName === "exactInputSingle"
      ? encodeFunctionData({ abi: routerAbi, functionName: "exactInputSingle", args: [{ ...decoded.args[0], recipient: agent }] })
      : encodeFunctionData({ abi: routerAbi, functionName: "exactOutputSingle", args: [{ ...decoded.args[0], recipient: agent }] });
    const modified = { ...quote, action: { ...old, transaction: { ...old.transaction, data } } };
    assert.equal(reviewedCopyTransaction(order, modified, follower, time * 1000), null);
  }
  const result = await quoteCopyExecution(setup({ allowance: BigInt(0) }).client, token, rawUsdc, false, follower, agent, () => time);
  assert("quote" in result && result.quote.action);
  const { quote } = result;
  const order = { wallet: agent, token, side: quote.side, amountRaw: String(rawUsdc) };
  assert.equal(reviewedCopyTransaction(order, quote, follower, time * 1000), quote.action!.transaction);
  const approval = quote.action!;
  const modified = { ...quote, action: { ...approval, transaction: { ...approval.transaction,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [quote.router, maxUint256] }) } } };
  assert.equal(reviewedCopyTransaction(order, modified, follower, time * 1000), null);
});
