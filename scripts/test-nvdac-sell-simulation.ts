import assert from "node:assert/strict";
import {
  decodeFunctionResult, encodeAbiParameters, encodeFunctionData, erc20Abi, formatEther, keccak256,
  numberToHex, parseAbi, serializeTransaction, size, toFunctionSelector, zeroAddress, type Address, type Hex,
} from "viem";
import { base } from "viem/chains";
import { createBaseRpc } from "@/lib/base/rpc";
import { aerodromeSlipstream, routerAbi, settlement } from "@/lib/b20/venues";
import { accountAbi, accountOwnerBytes } from "@/lib/copy-trading/account-model";
import { sizeCopy } from "@/lib/copy-trading/engine";
import { forkAuthorizationRequest, forkPolicyAbi } from "@/lib/copy-trading/fork-authorization";
import { verifyPolicy } from "@/lib/copy-trading/pilot-executor";
import { quoteCopyExecution } from "@/lib/performance/copy-execution";
import type { MarketClient } from "@/lib/performance/market";

// Loopback fork only. Wallet roles are emulated by eth_call code overrides.
const endpoint = "http://127.0.0.1:4399";
const rpc = createBaseRpc(undefined, endpoint);
const owner = "0x8952b45a7BDcc36fa36103f65cE90Ab70b177727";
const source = "0x76c845aa82A99Ec2D7799645b13963ddfcD43940";
const wallet = "0x072fBA5f7Cb54073E56749E1BF2950Fe77efE13A";
const executor = "0x788Ce36aF88931B6174F47a4978931B762b257C9";
const policy = "0x3f1357B670CdAc065F212E7cED9838Dde9Eb2A14";
const previousBuy = "0x72a9a4a930e649e39119b369331e8d4fb596142f393a9743077a8569e5851011";
const nvda = "0xb20000000000000000000078ee7ce2fE4908108C";
const pool = "0x853F5f1B92b16714Fe6CDA67CAad0856B83C7ab9";
const { router } = aerodromeSlipstream[2];
const usdc = settlement.address;
const inventory = BigInt(6_669), sourceOutput = BigInt(9_000), cap = BigInt(5_000);
const zero = BigInt(0), one = BigInt(1);
const multicallAbi = parseAbi([
  "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[])",
]);
const walletAbi = parseAbi([
  "function executeBatch((address target,uint256 value,bytes data)[] calls)",
  "function nextOwnerIndex() view returns(uint256)",
]);
const feeAbi = parseAbi(["function getL1FeeUpperBound(uint256) view returns(uint256)",
  "function getOperatorFee(uint256) view returns(uint256)"]);
const feeOracle = "0x420000000000000000000000000000000000000F";
type Call = { target: Address; callData: Hex; allowFailure?: boolean };
type Override = { code?: Hex; stateDiff?: Record<string, Hex> };
const aggregate = (calls: Call[]) => encodeFunctionData({
  abi: multicallAbi, functionName: "aggregate3", args: [calls.map(call => ({ ...call, allowFailure: call.allowFailure ?? false }))],
});
const unpack = (data: Hex) => decodeFunctionResult({ abi: multicallAbi, functionName: "aggregate3", data });
const word = (value: bigint) => numberToHex(value, { size: 32 });
const signal = (hash: Hex, index: number) => keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint32" }], [hash, index]));
const balance = (target: Address, account: Address): Call => ({
  target, callData: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [account] }),
});
const allowance = (account: Address): Call => ({
  target: nvda, callData: encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [account, router] }),
});
const transfer = (target: Address, recipient: Address, amount: bigint): Call => ({
  target, callData: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [recipient, amount] }),
});
const approve = (amount: bigint): Call => ({
  target: nvda, callData: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [router, amount] }),
});

async function main() {
  assert.match(await rpc.request({ method: "web3_clientVersion" }), /^anvil\//);
  await verifyPolicy(rpc, policy);
  const block = await rpc.getBlock();
  const at = numberToHex(block.number!);
  const request = async (method: "eth_call" | "eth_estimateGas", from: Address, to: Address, data: Hex,
    overrides: Record<string, Override>) => {
    const result = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(60_000), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method,
        params: [{ from, to, data }, at, overrides] }) }).then(r => r.json());
    assert(!result.error, result.error?.message);
    return result.result as Hex;
  };
  const code = await rpc.getCode({ address: base.contracts.multicall3.address });
  assert(code);
  const overrides = { [owner]: { code }, [source]: { code }, [executor]: { code } };
  const batch = async (caller: Address, calls: Call[]) => unpack(await request("eth_call", caller, caller, aggregate(calls), overrides));
  const readGrant = (data: Hex) => decodeFunctionResult({ abi: forkPolicyAbi, functionName: "grants", data });
  const grantCall: Call = { target: policy, callData: encodeFunctionData({ abi: forkPolicyAbi, functionName: "grants", args: [wallet] }) };
  const ownerCount: Call = { target: wallet, callData: encodeFunctionData({ abi: accountAbi, functionName: "ownerCount" }) };
  const initial = await batch(owner, [balance(nvda, owner), balance(nvda, wallet), balance(usdc, wallet), balance(nvda, source),
    grantCall, ownerCount, allowance(source)]);
  assert.deepEqual(initial.slice(0, 3).map(x => BigInt(x.returnData)), [inventory, zero, zero]);
  assert.equal(BigInt(initial[5].returnData), one);
  assert.equal(BigInt(initial[6].returnData), zero);
  const opening = BigInt(initial[3].returnData);
  const priorGrant = readGrant(initial[4].returnData);
  assert.equal(priorGrant[0], zeroAddress);
  const version = priorGrant[5] + one;
  const used = (hash: Hex, index: number): Call => ({ target: policy, callData: encodeFunctionData({
    abi: forkPolicyAbi, functionName: "used", args: [wallet, signal(hash, index)],
  }) });
  assert.equal(BigInt((await batch(owner, [used(previousBuy, 313)]))[0].returnData), one);
  const deposit = transfer(nvda, wallet, inventory);
  assert.equal(BigInt(await request("eth_call", owner, deposit.target, deposit.callData, {})), one);
  const depositGas = BigInt(await request("eth_estimateGas", owner, deposit.target, deposit.callData, {}));
  const quote = (amount: bigint) => quoteCopyExecution(rpc as unknown as MarketClient, nvda, amount, true, null, null,
    () => Number(block.timestamp), "aerodrome", { router, pool });
  const sourceQuote = await quote(sourceOutput);
  assert("quote" in sourceQuote, JSON.stringify(sourceQuote));
  const sourceLimit = BigInt(sourceQuote.quote.tokenLimitRaw);
  assert(sourceLimit <= BigInt(6_685), "The source sale would exceed the previously bought lot");
  const fromSource: Call[] = [approve(sourceLimit), {
    target: router, callData: encodeFunctionData({ abi: routerAbi, functionName: "exactOutputSingle", args: [{
      tokenIn: nvda, tokenOut: usdc, recipient: source, tickSpacing: 10, deadline: BigInt(sourceQuote.quote.expiresAt),
      amountOut: sourceOutput, amountInMaximum: sourceLimit, sqrtPriceLimitX96: zero,
    }] }),
  }];
  const [, sale] = await batch(source, fromSource);
  const sold = decodeFunctionResult({ abi: routerAbi, functionName: "exactOutputSingle", data: sale.returnData });
  const sizing = sizeCopy({ side: "SELL", usdcRaw: String(sourceOutput), assetRaw: String(sold) }, opening, zero, inventory, cap, cap);
  assert(sizing?.tokenCap);
  const followerQuote = await quote(sizing.amount);
  assert("quote" in followerQuote, JSON.stringify(followerQuote));
  const followerLimit = BigInt(followerQuote.quote.tokenLimitRaw);
  assert(followerLimit <= sizing.tokenCap, "Follower sale exceeds proportional holdings");

  const install = forkAuthorizationRequest({ owner, address: wallet }, policy, {
    executor, perOrder: sizing.amount, total: sizing.amount, expiry: block.timestamp + BigInt(900),
  });
  const localSell = word(one);
  const order = (hash: Hex, logIndex: number, sell: boolean): Call => ({
    target: policy, callData: encodeFunctionData({ abi: forkPolicyAbi, functionName: "trade", args: [wallet, {
      token: nvda, sell, usdc: sizing.amount, tokenLimit: followerLimit, deadline: BigInt(followerQuote.quote.expiresAt),
      sourceHash: hash, sourceLogIndex: logIndex, grantVersion: version,
    }] }),
  });
  const followerSale = order(localSell, 0, true);
  const stages: Call[] = [
    { target: source, callData: aggregate(fromSource) }, deposit,
    { target: install.to, callData: install.data },
    { target: executor, callData: aggregate([
      { ...order(previousBuy, 313, false), allowFailure: true }, followerSale,
      { ...order(word(BigInt(2)), 0, false), allowFailure: true },
    ]) }, grantCall, used(localSell, 0), balance(usdc, wallet), balance(nvda, wallet), allowance(wallet),
  ];
  const observed = await batch(owner, stages);
  assert.equal(BigInt(observed[1].returnData), one);
  const [replay, settled, excessBuy] = unpack(observed[3].returnData);
  assert.deepEqual(replay, { success: false, returnData: toFunctionSelector("Duplicate()") });
  assert(settled.success);
  assert.deepEqual(excessBuy, { success: false, returnData: toFunctionSelector("BudgetExceeded()") });
  assert.equal(readGrant(observed[4].returnData)[4], sizing.amount);
  const [consumed, dollars, remaining, routerAllowance] = observed.slice(5).map(x => BigInt(x.returnData));
  assert.equal(consumed, one);
  assert.equal(dollars, sizing.amount);
  assert(remaining < inventory && inventory - remaining <= followerLimit && routerAllowance === zero);

  const index = await rpc.readContract({ address: wallet, abi: walletAbi, functionName: "nextOwnerIndex" });
  const revoke: Call = { target: policy, callData: encodeFunctionData({ abi: forkPolicyAbi, functionName: "revoke" }) };
  const remove: Call = { target: wallet, callData: encodeFunctionData({ abi: accountAbi, functionName: "removeOwnerAtIndex",
    args: [index, accountOwnerBytes(policy)] }) };
  const cleanup: Call = { target: wallet, callData: encodeFunctionData({ abi: walletAbi, functionName: "executeBatch", args: [[
    revoke, remove, transfer(usdc, owner, dollars), transfer(nvda, owner, remaining),
  ].map(call => ({ ...call, value: zero, data: call.callData }))] }) };
  const final = await batch(owner, [...stages, cleanup, { target: source, callData: aggregate([approve(zero)]) },
    grantCall, ownerCount, balance(usdc, wallet), balance(nvda, wallet), allowance(source)]);
  assert.equal(readGrant(final[11].returnData)[0], zeroAddress);
  assert.deepEqual(final.slice(12).map(x => BigInt(x.returnData)), [one, zero, zero, zero]);

  // Estimate the executor's individual transaction with the simulated active grant and funding.
  const slot = (key: Address, value: bigint) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [key, value]));
  const owners = BigInt("0x97e2c6aad4ce5d562ebfaa00db6b9e0fb66ea5d8162ed5b243f51a2e03086f00");
  const membership = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [policy, owners + BigInt(3)]));
  const grantSlot = BigInt(slot(wallet, zero));
  const active = {
    [wallet]: { stateDiff: { [word(owners)]: word(index + one), [membership]: word(one) } },
    [policy]: { stateDiff: {
      [word(grantSlot)]: word(BigInt(executor) | ((block.timestamp + BigInt(900)) << BigInt(160))),
      [word(grantSlot + one)]: word(sizing.amount | (sizing.amount << BigInt(64)) | (version << BigInt(192))),
      [slot(wallet, BigInt(2))]: word(index + one),
    } },
    [nvda]: { stateDiff: { [slot(wallet, BigInt("0xc78b71fee795ddd74aff64ea9b2474194c938c3196430e10bb5f01ed48434004"))]: word(inventory) } },
  };
  const gas = BigInt(await request("eth_estimateGas", executor, policy, followerSale.callData, active));
  // Price the fork's gas estimates with Base Mainnet fees. Anvil suggests its own priority fee.
  const feeRpc = createBaseRpc(undefined, process.env.BASE_RPC_URL ?? "https://base-rpc.publicnode.com");
  assert.equal(await feeRpc.getChainId(), 8453);
  const [latest, tip, executorEth] = await Promise.all([feeRpc.getBlock(), feeRpc.estimateMaxPriorityFeePerGas(),
    feeRpc.getBalance({ address: executor })]);
  const feeBlock = await feeRpc.getBlock({ blockNumber: latest.number! - BigInt(100) });
  const blockNumber = feeBlock.number!;
  const maxFeePerGas = feeBlock.baseFeePerGas! * BigInt(2) + tip;
  const estimateFee = async (from: Address, call: Call, units: bigint) => {
    const gasLimit = (units * BigInt(110) + BigInt(99)) / BigInt(100);
    const nonce = await feeRpc.getTransactionCount({ address: from, blockNumber });
    const tx = serializeTransaction({ chainId: 8453, type: "eip1559", to: call.target, data: call.callData, value: zero,
      nonce, gas: gasLimit, maxFeePerGas, maxPriorityFeePerGas: tip });
    const [l1, operator] = await Promise.all([
      feeRpc.readContract({ address: feeOracle, abi: feeAbi, functionName: "getL1FeeUpperBound", args: [BigInt(size(tx))], blockNumber }),
      feeRpc.readContract({ address: feeOracle, abi: feeAbi, functionName: "getOperatorFee", args: [gasLimit], blockNumber }),
    ]);
    return gasLimit * maxFeePerGas + l1 + operator;
  };
  const [buffered, depositBuffered] = await Promise.all([estimateFee(executor, followerSale, gas),
    estimateFee(owner, deposit, depositGas)]);
  console.log({
    block: String(block.number), sourceStock: String(opening), sourceSpent: String(sold), sourceLimit: String(sourceLimit),
    followerUSDC: String(dollars), followerSpent: String(inventory - remaining), followerLimit: String(followerLimit),
    followerStockReturned: String(remaining), feeBlock: String(blockNumber), depositGas: String(depositGas),
    depositBufferedETH: formatEther(depositBuffered), copyGas: String(gas), copyBufferedETH: formatEther(buffered),
    executorETH: formatEther(executorEth),
  });
  assert(executorEth >= buffered && buffered <= BigInt(7_000_000_000_000), "Executor fee is above the pilot budget");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
