import assert from "node:assert/strict";
import {
  concatHex, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, erc20Abi, formatEther, keccak256, numberToHex,
  parseAbi, serializeTransaction, toFunctionSelector, zeroAddress, type Address, type Hex,
} from "viem";
import { base } from "viem/chains";
import artifact from "../contracts/B20CopyPolicy.artifact.json";
import { copyReleaseAssets } from "@/lib/b20/copy-release";
import { aerodromeSlipstream, routerAbi, settlement } from "@/lib/b20/venues";
import { createBaseRpc } from "@/lib/base/rpc";
import { accountAbi, accountOwnerBytes, withdrawalCalldata } from "@/lib/copy-trading/account-model";
import { forkAuthorizationRequest, forkPolicyAbi } from "@/lib/copy-trading/fork-authorization";
import { verifyPolicy } from "@/lib/copy-trading/pilot-executor";

// Read-only simulations on a loopback Base fork. Overrides exist only for one eth_call.
const block = BigInt(65_645_505);
const blockHash = "0xaeef6f59f7021c21d8ecaad0d040bc02f6aa44339314ba488f2d6a86ffa74716";
const forkUrl = "http://127.0.0.1:4399";
const wallet = "0x072fBA5f7Cb54073E56749E1BF2950Fe77efE13A";
const owner: Address = "0x8952b45a7BDcc36fa36103f65cE90Ab70b177727";
const source: Address = "0x76c845aa82A99Ec2D7799645b13963ddfcD43940";
const executor: Address = "0x788Ce36aF88931B6174F47a4978931B762b257C9";
const policy = "0x9880000000000000000000000000000000008457";
const legacyPolicy = "0xf66C34A6Aa05B9F16cF8Fc91E3F916971650953F";
const nvda = copyReleaseAssets.find(asset => asset.symbol === "NVDAc")!.address;
const usdc = settlement.address;
const oracleAbi = parseAbi(["function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"]);
const multicallAbi = parseAbi([
  "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[])",
]);
const usdcFeed = "0x7e860098F58bBFC8648a4311b374B1D669a2bc6B";
const nvdaFeed = "0x04689a41629776563E6822F76f2e57D148d28513";
const word = (value: bigint) => numberToHex(value, { size: 32 });
const at = numberToHex(block);
type Overrides = Record<string, { code?: string; stateDiff?: Record<string, Hex> }>;
type Call = { to: Address; data: Hex; from?: Address };

async function rpc<T>(method: "web3_clientVersion" | "eth_chainId" | "eth_getBlockByNumber" | "eth_getCode" |
  "eth_call" | "eth_estimateGas",
  params: unknown[] = []): Promise<T> {
  const response = await fetch(forkUrl, { method: "POST", headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(45_000), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const { result, error } = await response.json();
  if (error) throw Object.assign(new Error(error.message), { data: error.data });
  return result;
}
const simulate = (call: Call, overrides: Overrides = {}) => rpc<Hex>("eth_call", [call, at, overrides]);
const storageSlot = (type: "address" | "uint256", value: Address | bigint, slot: bigint) =>
  keccak256(encodeAbiParameters([{ type }, { type: "uint256" }], [value, slot]));

async function main() {
  assert.match(await rpc<string>("web3_clientVersion"), /^anvil\//);
  assert.equal(await rpc("eth_chainId"), "0x2105");
  const snapshot = await rpc<{ hash: Hex; timestamp: Hex }>("eth_getBlockByNumber", [at, false]);
  assert.equal(snapshot.hash, blockHash);
  assert.equal(await rpc("eth_getCode", [policy, at]), "0x");
  await verifyPolicy({
    getChainId: async () => 8453, getCode: async () => artifact.deployedBytecode as Hex,
  }, policy);
  await assert.rejects(verifyPolicy({
    getChainId: async () => 8453, getCode: address => rpc<Hex>("eth_getCode", [address.address, at]),
  }, legacyPolicy), /verified Base pilot policy/);

  const now = BigInt(snapshot.timestamp);
  const ownerStorage = BigInt("0x97e2c6aad4ce5d562ebfaa00db6b9e0fb66ea5d8162ed5b243f51a2e03086f00");
  const policyOwnerBytes = accountOwnerBytes(policy);
  const ownerIndexSlot = storageSlot("uint256", BigInt(2), ownerStorage + BigInt(2));
  const ownerMembershipSlot = keccak256(concatHex([policyOwnerBytes, word(ownerStorage + BigInt(3))]));
  const walletState = {
    [word(ownerStorage)]: word(BigInt(3)),
    [ownerIndexSlot]: word(BigInt(65)),
    [keccak256(ownerIndexSlot)]: policyOwnerBytes,
    [ownerMembershipSlot]: word(BigInt(1)),
  };

  // Fixture for the existing Solidity Grant storage layout, with no authorize call.
  const grantSlot = BigInt(storageSlot("address", wallet, BigInt(0)));
  const boundOwnerIndex = storageSlot("address", wallet, BigInt(2));
  const perOrder = BigInt(10_000), total = BigInt(20_000), allocation = BigInt(90_000);
  const makeGrant = (expiry = now + BigInt(3600), used = BigInt(0)) => ({
    [word(grantSlot)]: word(BigInt(executor) | expiry << BigInt(160)),
    [word(grantSlot + BigInt(1))]: word(perOrder | total << BigInt(64) | used << BigInt(128) | BigInt(1) << BigInt(192)),
    [boundOwnerIndex]: word(BigInt(3)),
  });
  const withGrant = (stateDiff = makeGrant()): Overrides => ({
    [wallet]: { stateDiff: walletState },
    [policy]: { code: artifact.deployedBytecode, stateDiff },
    ...tokenState,
  });
  const tokenState: Overrides = {};
  const balanceCall = (asset: Address, account: Address) => ({
    to: asset, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [account] }),
  });
  // Base USDC's balance mapping and the native base.b20 namespace's balance field.
  const b20Balances = BigInt("0xc78b71fee795ddd74aff64ea9b2474194c938c3196430e10bb5f01ed48434004");
  for (const [asset, slot, amount] of [[usdc, BigInt(9), allocation], [nvda, b20Balances, BigInt(7_000)]] as const) {
    tokenState[asset] = { stateDiff: { [storageSlot("address", wallet, slot)]: word(amount) } };
    assert.equal(BigInt(await simulate(balanceCall(asset, wallet), tokenState)), amount);
  }

  const price = async (to: Address) => decodeFunctionResult({ abi: oracleAbi, functionName: "latestRoundData",
    data: await simulate({ to, data: encodeFunctionData({ abi: oracleAbi, functionName: "latestRoundData" }) }) })[1];
  const notional = perOrder;
  const [dollarPrice, nvdaPrice] = await Promise.all([price(usdcFeed), price(nvdaFeed)]);
  const expectedTokens = (amount: bigint) => amount * dollarPrice * BigInt(100) / nvdaPrice;
  const expected = expectedTokens(notional);
  const order = { token: nvda, sell: false, usdc: notional, tokenLimit: (expected * BigInt(98) + BigInt(99)) / BigInt(100),
    deadline: now + BigInt(50), sourceHash: word(BigInt(1)), sourceLogIndex: 0, grantVersion: BigInt(1) };
  const trade = (patch: Partial<typeof order> = {}): Call => ({
    from: executor, to: policy, data: encodeFunctionData({ abi: forkPolicyAbi, functionName: "trade",
      args: [wallet, { ...order, ...patch }] }),
  });
  const reject = (error: string, call: Call, overrides = withGrant()) =>
    assert.rejects(simulate(call, overrides), { data: toFunctionSelector(error + "()") });

  const copyBuy = trade();
  const sellNotional = BigInt(4_400);
  const copySell = trade({ sell: true, usdc: sellNotional, tokenLimit: expectedTokens(sellNotional) * BigInt(102) / BigInt(100),
    sourceHash: word(BigInt(2)) });
  assert.equal(await simulate(copyBuy, withGrant()), "0x");
  assert.equal(await simulate(copySell, withGrant(makeGrant(now + BigInt(3600), notional))), "0x");
  console.log("NVDAc BUY and SELL settled in read-only EVM simulation");
  for (const asset of copyReleaseAssets.filter(asset => asset.address !== nvda)) {
    const data = await simulate({ to: policy, data: encodeFunctionData({
      abi: forkPolicyAbi, functionName: "market", args: [asset.address],
    }) }, withGrant());
    assert.deepEqual(decodeFunctionResult({ abi: forkPolicyAbi, functionName: "market", data }), [zeroAddress, zeroAddress]);
    await reject("InvalidMarket", trade({ token: asset.address }));
    await reject("InvalidMarket", trade({ token: asset.address, sell: true }));
  }
  console.log("All nine other release-catalog tokens rejected for BUY and SELL");
  await reject("BudgetExceeded", trade({ usdc: perOrder + BigInt(1) }));
  await reject("BudgetExceeded", trade(), withGrant(makeGrant(now + BigInt(3600), total - notional + BigInt(1))));
  await reject("Expired", trade(), withGrant(makeGrant(now)));
  await reject("Expired", trade({ deadline: now - BigInt(1) }));

  // Run a batch as the primary owner so each check can read the preceding call's simulated result.
  const multicallCode = await rpc<Hex>("eth_getCode", [base.contracts.multicall3.address, at]);
  assert.notEqual(multicallCode, "0x");
  const batch = async (sender: Address, calls: Call[], overrides = withGrant()) => {
    const data = encodeFunctionData({ abi: multicallAbi, functionName: "aggregate3", args: [
      calls.map(({ to, data }) => ({ target: to, callData: data, allowFailure: false })),
    ] });
    const result = await simulate({ from: sender, to: sender, data }, { ...overrides, [sender]: { code: multicallCode } });
    return decodeFunctionResult({ abi: multicallAbi, functionName: "aggregate3", data: result }).map(call => call.returnData);
  };
  const asOwner = (calls: Call[]) => batch(owner, calls);
  const revoke = forkAuthorizationRequest({ address: wallet, owner }, policy);
  const grantData = encodeFunctionData({ abi: forkPolicyAbi, functionName: "grants", args: [wallet] });
  const readGrant = (data: Hex) => decodeFunctionResult({ abi: forkPolicyAbi, functionName: "grants", data });
  const roundTrip = withGrant();
  roundTrip[nvda] = { stateDiff: { [storageSlot("address", wallet, b20Balances)]: word(BigInt(0)) } };
  const [, , settledGrant, cashAfter, stockAfter] = await batch(executor, [
    copyBuy, copySell, { to: policy, data: grantData }, balanceCall(usdc, wallet), balanceCall(nvda, wallet),
  ], roundTrip);
  assert.equal(readGrant(settledGrant)[4], notional + sellNotional);
  assert.equal(BigInt(cashAfter), allocation - notional + sellNotional);
  assert(BigInt(stockAfter) > BigInt(0));
  console.log("One grant settled the pilot-size BUY and proportional SELL in sequence");
  const [beforeGrant, , afterGrant] = await asOwner([
    { to: policy, data: grantData }, { to: revoke.to, data: revoke.data }, { to: policy, data: grantData },
  ]);
  assert.equal(readGrant(beforeGrant)[0], executor);
  assert.deepEqual(readGrant(afterGrant), [zeroAddress, BigInt(0), BigInt(0), BigInt(0), BigInt(0), BigInt(1)]);
  await reject("Unauthorized", trade(), withGrant({ ...makeGrant(), [word(grantSlot)]: word(BigInt(0)) }));
  const removeOwner = encodeFunctionData({
    abi: accountAbi, functionName: "removeOwnerAtIndex", args: [BigInt(2), policyOwnerBytes],
  });
  const ownerCount = encodeFunctionData({ abi: accountAbi, functionName: "ownerCount" });
  const [, afterRemoval] = await asOwner([{ to: wallet, data: removeOwner }, { to: wallet, data: ownerCount }]);
  assert.equal(BigInt(afterRemoval), BigInt(1));
  for (const asset of [usdc, nvda]) {
    const amount = BigInt(1);
    const [ownerBefore, walletBefore, , ownerAfter, walletAfter] = await asOwner([
      balanceCall(asset, owner), balanceCall(asset, wallet), { to: wallet, data: withdrawalCalldata(owner, asset, amount) },
      balanceCall(asset, owner), balanceCall(asset, wallet),
    ]);
    assert.equal(BigInt(ownerAfter) - BigInt(ownerBefore), amount);
    assert.equal(BigInt(walletBefore) - BigInt(walletAfter), amount);
  }
  console.log("Per-order and cumulative caps, expiry, revocation, module removal and owner withdrawals passed");

  const install = forkAuthorizationRequest({ address: wallet, owner }, policy, {
    executor, perOrder, total, expiry: now + BigInt(3600),
  });
  const { router } = aerodromeSlipstream[2];
  const approve = (to: Address, amount: bigint) => ({ from: source, to,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [router, amount] }) });
  const sourceSwap = { tickSpacing: 10, recipient: source, deadline: order.deadline, sqrtPriceLimitX96: BigInt(0) };
  const sourceSellOut = BigInt(9_000);
  const sourceSellMax = expectedTokens(sourceSellOut) * BigInt(102) / BigInt(100);
  const sourceBuy = { from: source, to: router, data: encodeFunctionData({
    abi: routerAbi, functionName: "exactInputSingle", args: [{ ...sourceSwap, tokenIn: usdc, tokenOut: nvda,
      amountIn: notional, amountOutMinimum: order.tokenLimit }],
  }) };
  const sourceSell = { from: source, to: router, data: encodeFunctionData({
    abi: routerAbi, functionName: "exactOutputSingle", args: [{ ...sourceSwap, tokenIn: nvda, tokenOut: usdc,
      amountOut: sourceSellOut, amountInMaximum: sourceSellMax }],
  }) };
  const allowanceState = (asset: Address, slot: bigint, amount: bigint): Overrides => ({
    [asset]: { stateDiff: {
      [storageSlot("address", router, BigInt(storageSlot("address", source, slot)))]: word(amount),
    } },
  });
  const operations: [string, Call, Overrides?][] = [
    ["fund", { from: owner, to: usdc, data: encodeFunctionData({
      abi: erc20Abi, functionName: "transfer", args: [wallet, allocation],
    }) }],
    ["installAndAuthorize", install, { [policy]: { code: artifact.deployedBytecode } }],
    ["approveSourceUSDC", approve(usdc, notional)],
    ["sourceBuy", sourceBuy, allowanceState(usdc, BigInt(10), notional)],
    ["copyBuy", copyBuy, withGrant()],
    ["approveSourceNVDAc", approve(nvda, sourceSellMax)],
    ["sourceSell", sourceSell, allowanceState(nvda, b20Balances + BigInt(1), sourceSellMax)],
    ["copySell", copySell, withGrant(makeGrant(now + BigInt(3600), notional))],
    ["revoke", revoke, withGrant()],
    ["removePolicy", { from: owner, to: wallet, data: removeOwner }, withGrant()],
    ["withdrawUSDC", { from: owner, to: wallet, data: withdrawalCalldata(owner, usdc, BigInt(cashAfter)) }, withGrant()],
    ["withdrawNVDAc", { from: owner, to: wallet, data: withdrawalCalldata(owner, nvda, BigInt(stockAfter)) }, withGrant()],
    ["clearSourceNVDAcApproval", approve(nvda, BigInt(0)), allowanceState(nvda, b20Balances + BigInt(1), BigInt(1))],
  ];
  const gas = await Promise.all(operations.map(async ([name, call, overrides = {}]) => ({
    name, call, units: BigInt(await rpc<Hex>("eth_estimateGas", [call, at, overrides])),
  })));
  console.log("Pilot unsigned fork gas estimates", Object.fromEntries(gas.map(({ name, units }) => [name, String(units)])));

  if (process.argv.includes("--live-fees")) {
    const client = createBaseRpc();
    const [chainId, block, tip] = await Promise.all([client.getChainId(), client.getBlock(), client.estimateMaxPriorityFeePerGas()]);
    assert.equal(chainId, 8453);
    assert(block.baseFeePerGas !== null);
    const effectiveGasPrice = block.baseFeePerGas + tip;
    const prices = parseAbi(["function getL1Fee(bytes) view returns(uint256)", "function getOperatorFee(uint256) view returns(uint256)"]);
    const oracle = "0x420000000000000000000000000000000000000F";
    const nonces = new Map<Address, number>(await Promise.all([owner, source, executor].map(async address =>
      [address, await client.getTransactionCount({ address, blockNumber: block.number })] as const)));
    let totalCost = BigInt(0), totalL1 = BigInt(0);
    for (const { name, call, units } of gas) {
      const sender = call.from!;
      const nonce = nonces.get(sender)!;
      nonces.set(sender, nonce + 1);
      const unsigned = serializeTransaction({ type: "eip1559", chainId, nonce, to: call.to, data: call.data,
        gas: units, value: BigInt(0), maxFeePerGas: effectiveGasPrice, maxPriorityFeePerGas: tip });
      const [l1, operator] = await Promise.all([
        client.readContract({ address: oracle, abi: prices, functionName: "getL1Fee", args: [unsigned], blockNumber: block.number }),
        client.readContract({ address: oracle, abi: prices, functionName: "getOperatorFee", args: [units], blockNumber: block.number }),
      ]);
      const cost = units * effectiveGasPrice + l1 + operator;
      totalCost += cost;
      totalL1 += l1;
      console.log(name, { l1Eth: formatEther(l1), estimatedEth: formatEther(cost) });
    }
    console.log("Pilot fee snapshot, excluding policy deployment", {
      block: String(block.number), l1Eth: formatEther(totalL1), estimatedEth: formatEther(totalCost),
    });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
