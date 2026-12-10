import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, parseAbi, toEventSelector, zeroAddress, type Address, type Hash, type Log } from "viem";
import { b20Assets } from "../lib/b20/assets";
import { classifyTrade, type Observation, type TradeReaders } from "../lib/b20/classification";
import { transferEvent } from "../lib/b20/evidence";
import { dromos, entryPointAbi, entryPoints, routerAbi, settlement, slipstream, swapAbi } from "../lib/b20/venues";

const wallet: Address = "0x0000000000000000000000000000000000000011";
const other: Address = "0x0000000000000000000000000000000000000022";
const pool: Address = "0x0000000000000000000000000000000000000033";
const asset = b20Assets[0];
const venue = slipstream[2];
const hash: Hash = `0x${"01".repeat(32)}`;
const blockHash: Hash = `0x${"02".repeat(32)}`;
const block = BigInt(59000000);
const stock = BigInt(123456789);
const usdc = BigInt(39000000);
const zero = BigInt(0);

function log(address: Address, logIndex: number, topics: Log["topics"], data: Log["data"]): Log {
  return { address, logIndex, data, topics, blockHash, blockNumber: block, transactionHash: hash, transactionIndex: 0, removed: false };
}

function transfer(token: Address, from: Address, to: Address, value: bigint, index: number) {
  const topics = encodeEventTopics({ abi: [transferEvent], eventName: "Transfer", args: { from, to } });
  return log(token, index, topics as Log["topics"], encodeAbiParameters([{ type: "uint256" }], [value]));
}

function fixture(buy = true, exactOutput = false, deployment: { router: Address; factory: Address } = venue) {
  const tokenIn = buy ? settlement.address : asset.address;
  const tokenOut = buy ? asset.address : settlement.address;
  const amountIn = buy ? usdc : stock;
  const amountOut = buy ? stock : usdc;
  const common = { tokenIn, tokenOut, tickSpacing: 10, recipient: wallet, deadline: BigInt(1800000000), sqrtPriceLimitX96: zero };
  const input = exactOutput
    ? encodeFunctionData({ abi: routerAbi, functionName: "exactOutputSingle", args: [{ ...common, amountOut, amountInMaximum: amountIn }] })
    : encodeFunctionData({ abi: routerAbi, functionName: "exactInputSingle", args: [{ ...common, amountIn, amountOutMinimum: amountOut }] });
  const tx = { hash, blockHash, blockNumber: block, from: wallet as Address, to: deployment.router as Address, value: zero, input };
  const topics = encodeEventTopics({ abi: swapAbi, eventName: "Swap", args: { sender: deployment.router, recipient: wallet } });
  const data = encodeAbiParameters([
    { type: "int256" }, { type: "int256" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" },
  ], [buy ? usdc : -usdc, buy ? -stock : stock, BigInt(1), BigInt(1000), 2]);
  const logs = [transfer(tokenOut, pool, wallet, amountOut, 10), transfer(tokenIn, wallet, pool, amountIn, 11),
    log(pool, 12, topics as Log["topics"], data)];
  const receipt: Parameters<typeof classifyTrade>[2] = { from: wallet, to: deployment.router, status: "success", logs };
  const event: Observation = { asset, from: buy ? pool : wallet, to: buy ? wallet : pool, raw: stock, hash, block, blockHash, logIndex: buy ? 10 : 11 };
  const readers: TradeReaders = {
    transaction: async () => tx,
    pool: async (...params) => { assert.deepEqual(params, [deployment.factory, tokenIn, tokenOut, 10, blockHash]); return pool; },
  };
  return { receipt, event, readers, tx };
}

test("verifies exact-input BUY and exact-output SELL with matching factory and wallet settlement", async () => {
  for (const buy of [true, false]) {
    const { event, receipt, readers } = fixture(buy, !buy);
    const proof = await classifyTrade(event, wallet, receipt, true, readers);
    assert.equal(proof.kind, buy ? "buy" : "sell");
    if (proof.kind !== "buy" && proof.kind !== "sell") assert.fail(proof.reason);
    assert.equal(proof.pool, pool);
    assert.equal(proof.settlementRaw, usdc);
    assert.equal(proof.swapIndex, 12);
    assert.equal(proof.settlementIndex, buy ? 11 : 10);
  }
});

test("classifies an ordinary ERC-20 transfer with exact calldata and one receipt log", async () => {
  const { event, receipt, readers, tx } = fixture(false);
  const input = encodeFunctionData({ abi: parseAbi(["function transfer(address to,uint256 amount)"]), functionName: "transfer", args: [other, stock] });
  const directEvent = { ...event, to: other };
  const directReceipt = { ...receipt, to: asset.address, logs: [transfer(asset.address, wallet, other, stock, 11)] };
  assert.equal((await classifyTrade(directEvent, wallet, directReceipt, true, {
    ...readers, transaction: async () => ({ ...tx, to: asset.address, input }),
  })).kind, "transfer");
});

test("rejects failed and unconfirmed receipts without querying venue metadata", async () => {
  const { event, receipt } = fixture();
  const shouldNotCall = async (): Promise<never> => assert.fail("unexpected RPC");
  const readers = { transaction: shouldNotCall, pool: shouldNotCall };
  for (const [proof, confirmed] of [[{ ...receipt, status: "reverted" }, true], [null, false], [receipt, false]] as const) {
    assert.equal((await classifyTrade(event, wallet, proof, confirmed, readers)).kind, "unclassified");
  }
});

test("rejects multiple swaps, split fills, mismatched settlement and extra token movement", async () => {
  const { event, receipt, readers } = fixture();
  for (const logs of [
    [...receipt.logs, { ...receipt.logs[2], logIndex: 13 }],
    [...receipt.logs, transfer(asset.address, pool, wallet, BigInt(1), 13)],
    [receipt.logs[0], transfer(settlement.address, wallet, pool, usdc - BigInt(1), 11), receipt.logs[2]],
    [receipt.logs[0], transfer(settlement.address, other, pool, usdc, 11), receipt.logs[2]],
  ]) assert.equal((await classifyTrade(event, wallet, { ...receipt, logs }, true, readers)).kind, "unclassified");
});

test("rejects partial execution, aggregator calldata, and ambiguous wallet attribution", async () => {
  const { event, receipt, readers, tx } = fixture();
  const args = { tokenIn: settlement.address, tokenOut: asset.address, tickSpacing: 10, recipient: wallet,
    deadline: BigInt(1800000000), sqrtPriceLimitX96: BigInt(4), amountOutMinimum: stock, amountIn: usdc + BigInt(1) };
  const partial = encodeFunctionData({ abi: routerAbi, functionName: "exactInputSingle", args: [args] });
  for (const t of [{ ...tx, input: partial }, { ...tx, input: "0xac9650d8" as const },
    { ...tx, from: other }, { ...tx, value: BigInt(1) }]) {
    assert.equal((await classifyTrade(event, wallet, { ...receipt, from: t.from }, true, { ...readers, transaction: async () => t })).kind, "unclassified");
  }
});

test("does not trust a shared Swap signature or an emitter not returned by the historical factory", async () => {
  const { event, receipt, readers } = fixture();
  assert.equal((await classifyTrade(event, wallet, { ...receipt, to: other }, true, readers)).kind, "unclassified");
  assert.equal((await classifyTrade(event, wallet, receipt, true, { ...readers, pool: async () => other })).kind, "unclassified");
});

test("transaction and factory RPC failures return sanitized unclassified results", async () => {
  const { event, receipt, readers } = fixture();
  const fail = async (): Promise<never> => { throw new Error("provider.invalid/private-key"); };
  const transaction = await classifyTrade(event, wallet, receipt, true, { ...readers, transaction: fail });
  const factory = await classifyTrade(event, wallet, receipt, true, { ...readers, pool: fail });
  for (const result of [transaction, factory]) {
    assert.equal(result.kind, "unclassified");
    assert.match(result.reason, /unavailable from Base RPC/);
    assert.doesNotMatch(result.reason, /private-key/);
  }
});

const intermediary: Address = "0x0000000000000000000000000000000000000044";
const bundler: Address = "0x0000000000000000000000000000000000000055";
const entry = entryPoints[2];
const operationHash: Hash = `0x${"07".repeat(32)}`;

function routedFixture(buy = true, target: Address = intermediary, sender: Address = wallet) {
  const { event, receipt, tx } = fixture(buy, false, dromos);
  const swap = {
    ...receipt.logs[2],
    topics: encodeEventTopics({ abi: swapAbi, eventName: "Swap", args: { sender: intermediary, recipient: wallet } }) as Log["topics"],
  };
  const routedTx = { ...tx, to: target, from: sender };
  const readers: TradeReaders = {
    transaction: async () => routedTx,
    poolIdentity: async (...args) => {
      assert.deepEqual(args, [pool, blockHash]);
      return { factory: dromos.factory, spacing: 10 };
    },
    pool: async (...args) => {
      assert.deepEqual(args, [dromos.factory, asset.address, settlement.address, 10, blockHash]);
      return pool;
    },
  };
  return { event, receipt: { ...receipt, to: target, from: sender, logs: [receipt.logs[0], receipt.logs[1], swap] }, readers, routedTx };
}

function before(index = 9, address: Address = entry): Log {
  return log(address, index, [toEventSelector(entryPointAbi[0])], "0x");
}

function operation(index = 13, sender: Address = wallet, success = true, address: Address = entry): Log {
  const topics = encodeEventTopics({ abi: entryPointAbi, eventName: "UserOperationEvent",
    args: { userOpHash: operationHash, sender, paymaster: zeroAddress } });
  const data = encodeAbiParameters([{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }],
    [BigInt(1), success, BigInt(12345), BigInt(50000)]);
  return log(address, index, topics as Log["topics"], data);
}

test("recognizes the bytecode-verified Dromos router without loosening its calldata checks", async () => {
  const { event, receipt, readers } = fixture(true, false, dromos);
  const result = await classifyTrade(event, wallet, receipt, true, readers);
  assert.equal(result.kind, "buy");
  if (result.kind === "buy" || result.kind === "sell") assert.equal(result.method, "exactInputSingle");
});

test("reconciles isolated routed BUY and SELL only when both wallet flows match pool deltas", async () => {
  for (const buy of [true, false]) {
    const { event, receipt, readers } = routedFixture(buy);
    const result = await classifyTrade(event, wallet, receipt, true, readers);
    assert.equal(result.kind, buy ? "buy" : "sell");
    if (result.kind !== "buy" && result.kind !== "sell") assert.fail(result.reason);
    assert.equal(result.method, "receipt");
    assert.deepEqual(result.poolDeltas, { stock: buy ? -stock : stock, usdc: buy ? usdc : -usdc });
    assert.equal(result.settlementRaw, usdc);
    assert.equal(result.settlementIndex, buy ? 11 : 10);
    assert.equal(result.swapIndex, 12);
    assert.deepEqual(result.route, { target: intermediary, attribution: { kind: "sender" } });
  }
});

test("matches a single successful canonical UserOperation and explains its independent gas cost", async () => {
  const { event, receipt, readers } = routedFixture(true, entry, bundler);
  const result = await classifyTrade(event, wallet, { ...receipt, logs: [before(), ...receipt.logs, operation()] }, true, readers);
  assert.equal(result.kind, "buy");
  if (result.kind !== "buy" || result.route?.attribution.kind !== "user-operation") assert.fail("Missing operation proof");
  assert.deepEqual(result.route.attribution, { kind: "user-operation", entryPoint: entry, hash: operationHash,
    startIndex: 9, index: 13, gasCost: BigInt(12345), paymaster: zeroAddress });
});

test("rejects incomplete, spoofed, failed, mismatched, or batched ERC-4337 attribution", async () => {
  const { event, receipt, readers } = routedFixture(true, entry, bundler);
  for (const logs of [
    [...receipt.logs, operation()],
    [before(), ...receipt.logs, operation(13, other)],
    [before(), ...receipt.logs, operation(13, wallet, false)],
    [before(), ...receipt.logs, operation(13, wallet, true, other)],
    [before(), ...receipt.logs, operation(), operation(14)],
    [before(11), ...receipt.logs, operation()],
    [before(), ...receipt.logs, operation(11)],
  ]) assert.equal((await classifyTrade(event, wallet, { ...receipt, logs }, true, readers)).kind, "unclassified");
});

test("rejects routed liquidity, unrelated swaps, extra transfers and nets that do not settle with the wallet", async () => {
  const { event, receipt, readers } = routedFixture();
  const [stockLeg, quoteLeg, swap] = receipt.logs;
  for (const logs of [
    [stockLeg, quoteLeg],
    [...receipt.logs, log(pool, 13, [toEventSelector("Mint(address,int24,int24,uint128,uint256,uint256)")], "0x")],
    [...receipt.logs, { ...swap, logIndex: 13 }],
    [...receipt.logs, { ...quoteLeg, logIndex: 13 }],
    [stockLeg, transfer(settlement.address, wallet, intermediary, usdc, 11), swap],
    [stockLeg, transfer(settlement.address, wallet, pool, usdc + BigInt(1), 11), swap],
    [stockLeg, quoteLeg, { ...swap, logIndex: 9 }],
  ]) assert.equal((await classifyTrade(event, wallet, { ...receipt, logs }, true, readers)).kind, "unclassified");
  assert.equal((await classifyTrade(event, wallet, { ...receipt, from: other }, true, readers)).kind, "unclassified");
});

test("fails closed if a historical pool mapping, transaction envelope, or settlement scope is unavailable", async () => {
  const { event, receipt, readers, routedTx } = routedFixture();
  for (const substitute of [
    { ...readers, pool: async () => other },
    { ...readers, poolIdentity: async () => ({ factory: other, spacing: 10 }) },
    { ...readers, poolIdentity: async () => { throw Error("RPC failure"); } },
    { ...readers, transaction: async () => ({ ...routedTx, value: BigInt(1) }) },
    { ...readers, transaction: async () => null },
  ]) assert.equal((await classifyTrade(event, wallet, receipt, true, substitute)).kind, "unclassified");
});
