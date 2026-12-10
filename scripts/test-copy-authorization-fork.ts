import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  encodeAbiParameters, encodeFunctionData, erc20Abi, getAddress, keccak256, numberToHex, parseAbi, zeroAddress,
  type Abi, type Address, type Hash, type Hex,
} from "viem";
import { copyReleaseAssets } from "@/lib/b20/copy-release";
import { aerodromeSlipstream, factoryAbi as poolFactoryAbi, routerAbi, settlement } from "@/lib/b20/venues";
import { identityRegistry, identityRegistryAbi } from "@/lib/identity/registry";
import {
  accountAbi, accountFactory, accountImplementation, accountOwnerBytes, buildAccountRequest, factoryAbi, withdrawalCalldata,
} from "@/lib/copy-trading/account-model";
import { createTradingAccounts } from "@/lib/copy-trading/accounts";
import { baseForkBlock, baseForkUrl, createCopyFork, executeForkCopy, forkAuthorizationRequest, forkPolicyAbi, processForkSignal, type CopyTransport } from "@/lib/copy-trading/fork-authorization";
import { pilotBalance, policySender, readPilotExecutor, signingForkChain, verifyPolicy } from "@/lib/copy-trading/pilot-executor";
import { monitorWallet, type Monitor, type SourceTrade } from "@/lib/copy-trading/monitor";
import { createCopyJournal } from "@/lib/copy-trading/order-journal";
import { proveRealizedCopyPnl } from "@/lib/copy-trading/pnl";
import { createStrategies } from "@/lib/copy-trading/strategies";
import { quoteCopyExecution } from "@/lib/performance/copy-execution";
import type { MarketClient } from "@/lib/performance/market";
import { createMemoryStore } from "@/lib/storage/atomic";
import { createPostgresStore, postgresPool } from "@/lib/storage/postgres";

const mainOwner = getAddress("0x9880000000000000000000000000000000008453");
const otherOwner = getAddress("0x9880000000000000000000000000000000008454");
const usePilotExecutor = process.argv.includes("--pilot-executor");
const executor = usePilotExecutor ? readPilotExecutor("0x8952b45a7BDcc36fa36103f65cE90Ab70b177727") : null;
const relay = executor?.address ?? getAddress("0x9880000000000000000000000000000000008455");
const otherRelay = getAddress("0x9880000000000000000000000000000000008456");
const leader = getAddress("0x26542d0bc93a63c141a21956337f18773b237882");
const leaderAgentId = "17878";
const { router, factory } = aerodromeSlipstream[2];
const token = copyReleaseAssets.find(asset => asset.symbol === "NVDAc")!.address;
const USDC = settlement.address;
const zero = BigInt(0);
const raw = (dollars: number) => BigInt(dollars) * BigInt(1_000_000);
const pilotFunding = raw(1);
const pilotOrderCap = executor ? pilotFunding : pilotFunding / BigInt(2);
const pilotTurnoverCap = executor ? raw(2) : pilotFunding;
const walletWrite = parseAbi([
  "function isValidSignature(bytes32 hash,bytes signature) view returns(bytes4)",
  "function implementation() view returns(address)",
  "function addOwnerAddress(address owner)",
]);
const oracleAbi = parseAbi([
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
]);
const usdcFeed = "0x7e860098F58bBFC8648a4311b374B1D669a2bc6B";
const database = process.argv.includes("--postgres") ? postgresPool("postgresql://127.0.0.1:55489/postgres", false) : null;

function compilePolicy() {
  const compilerPath = process.argv[2];
  if (!compilerPath?.startsWith("/")) throw new Error("Pass the absolute path to the pinned solc 0.8.30 package.");
  const solc = createRequire(process.cwd() + "/package.json")(compilerPath);
  assert.match(solc.version(), /^0\.8\.30\+/);
  const name = "B20CopyPolicy.sol";
  const settings = { evmVersion: "prague", optimizer: { enabled: true, runs: 200 },
    outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode"] } } };
  const compiled = JSON.parse(solc.compile(JSON.stringify({ language: "Solidity",
    sources: { [name]: { content: readFileSync("contracts/" + name, "utf8") } },
    settings,
  })));
  const problem = compiled.errors?.find((error: { severity: string }) => error.severity === "error");
  assert(!problem, problem?.formattedMessage);
  const artifact = compiled.contracts[name].B20CopyPolicy;
  assert.deepEqual(artifact.evm.deployedBytecode.immutableReferences, {});
  return { contractName: "B20CopyPolicy", sourceName: name, compiler: String(solc.version()), settings,
    abi: artifact.abi as Abi, bytecode: `0x${artifact.evm.bytecode.object}` as Hex,
    deployedBytecode: `0x${artifact.evm.deployedBytecode.object}` as Hex };
}

async function main() {
  const artifact = compilePolicy();
  const { bytecode, abi, deployedBytecode } = artifact;
  assert.deepEqual(abi.find(item => item.type === "constructor")?.inputs, []);
  const artifactPath = process.argv.find(arg => arg.startsWith("--artifact="))?.slice("--artifact=".length);
  if (artifactPath) writeFileSync(artifactPath, JSON.stringify(artifact, null, 2) + "\n");
  if (process.argv.includes("--compile-only")) {
    console.log("Base policy compiled", { creationHash: keccak256(bytecode), runtimeHash: keccak256(deployedBytecode) });
    return;
  }
  const fork = await createCopyFork();
  const rpc = executor ? { ...fork.rpc, getChainId: async () => {
    const actual = await fork.rpc.getChainId();
    // The read evidence still comes from the checked Base fork. Only its signing
    // domain changes, so a signed fixture can never be submitted on Base.
    return actual === signingForkChain ? 8453 : actual;
  } } : fork.rpc;
  assert.equal((await rpc.getBlockNumber()), baseForkBlock, "Use a fresh pinned fork");
  assert.equal(await rpc.readContract({ address: accountFactory, abi: factoryAbi, functionName: "implementation" }), accountImplementation);
  assert((await rpc.getCode({ address: "0xFdE76E26d450d6968F7F92323088d9c50179e15B" }))!.length > 2);
  async function rawLocal(method: "anvil_setBalance" | "anvil_setStorageAt" | "evm_setNextBlockTimestamp" | "anvil_mine" | "anvil_setChainId",
    ...params: (number | string)[]) {
    const result = await fetch(baseForkUrl, { method: "POST", headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(25_000), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then(res => res.json());
    if (result.error) throw new Error(result.error.message);
    return result.result;
  }
  const nextBlock = async () => rawLocal("evm_setNextBlockTimestamp", Number((await rpc.getBlock()).timestamp) + 1);
  const mineFinality = async () => {
    const earlier = (await rpc.getBlock()).number!;
    if ((await rpc.getBlock({ blockTag: "finalized" })).number! < earlier) await rawLocal("anvil_mine", "0x42", "0x1");
    assert((await rpc.getBlock({ blockTag: "finalized" })).number! >= earlier);
  };
  async function mined(from: Address, to: Address | null, calldata: Hex, expected: "success" | "reverted" = "success") {
    await nextBlock();
    const hash = await fork.send(from, to, calldata);
    const receipt = await rpc.waitForTransactionReceipt({ hash, timeout: 15_000 });
    assert.equal(receipt.status, expected);
    return receipt;
  }
  const balance = (asset: Address, wallet: Address) => rpc.readContract({ address: asset, abi: erc20Abi,
    functionName: "balanceOf", args: [wallet] });
  const allowance = (asset: Address, wallet: Address) => rpc.readContract({ address: asset, abi: erc20Abi,
    functionName: "allowance", args: [wallet, router] });
  const approve = (amount: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [router, amount] });
  for (const wallet of [mainOwner, otherOwner, leader, relay, otherRelay]) {
    await rawLocal("anvil_setBalance", wallet, "0x8ac7230489e80000");
  }
  await rawLocal("anvil_mine", "0x21", "0x1");
  const deployment = await mined(mainOwner, null, bytecode);
  assert(deployment.blockNumber > baseForkBlock + BigInt(32));
  assert(deployment.contractAddress);
  const policy = deployment.contractAddress;
  const creation = await rpc.getTransaction({ hash: deployment.transactionHash });
  assert.equal(creation.to, null);
  assert.equal(creation.value, zero);
  assert.equal(creation.input, bytecode);
  assert.equal(await rpc.getCode({ address: policy }), deployedBytecode);
  if (executor) {
    await verifyPolicy(fork.rpc, policy);
    await rawLocal("anvil_setChainId", signingForkChain);
    assert.equal(await fork.rpc.getChainId(), signingForkChain);
  }
  console.log("Fork policy bytecode verified", { creationHash: keccak256(bytecode), runtimeHash: keccak256(deployedBytecode) });
  const readGrant = (wallet: Address) => rpc.readContract({ address: policy, abi: forkPolicyAbi, functionName: "grants", args: [wallet] });
  const marketQuote = (asset: Address, amount: bigint, sell: boolean, now: number) =>
    quoteCopyExecution(rpc as unknown as MarketClient, asset, amount, sell, null, null, () => now, "aerodrome");
  const marketBlock = await rpc.getBlock();
  async function oraclePrice(address: Address) {
    const [decimals, [, answer, , updatedAt]] = await Promise.all([
      rpc.readContract({ address, abi: oracleAbi, functionName: "decimals", blockNumber: marketBlock.number }),
      rpc.readContract({ address, abi: oracleAbi, functionName: "latestRoundData", blockNumber: marketBlock.number }),
    ]);
    assert(decimals === 8 && answer > zero && updatedAt > zero && updatedAt <= marketBlock.timestamp &&
      marketBlock.timestamp - updatedAt <= BigInt(86_400), "Oracle is invalid or stale: " + address);
    return answer;
  }
  const dollar = await oraclePrice(usdcFeed);
  assert(dollar >= BigInt(98e6) && dollar <= BigInt(102e6));
  for (const asset of copyReleaseAssets) {
    const [approvedPool, feed] = await rpc.readContract({ address: policy, abi: forkPolicyAbi, functionName: "market", args: [asset.address] });
    if (asset.address !== token) {
      assert.equal(approvedPool, zeroAddress);
      assert.equal(feed, zeroAddress);
      continue;
    }
    const registered = await rpc.readContract({ address: factory, abi: poolFactoryAbi,
      functionName: "getPool", args: [USDC, asset.address, 10] });
    assert.notEqual(approvedPool, zeroAddress);
    assert.equal(approvedPool, registered);
    const expected = pilotFunding * dollar * BigInt(100) / await oraclePrice(feed);
    for (const sell of [false, true]) {
      const result = await marketQuote(token, pilotFunding, sell, Number(marketBlock.timestamp));
      assert("quote" in result, JSON.stringify(result));
      assert.equal(result.quote.pool, approvedPool);
      assert.equal(result.quote.router, router);
      const limit = BigInt(result.quote.tokenLimitRaw);
      assert(sell ? limit <= expected * BigInt(102) / BigInt(100)
        : limit >= (expected * BigInt(98) + BigInt(99)) / BigInt(100), "Pilot quote exceeds the oracle bound");
      console.log("1 USDC market check", { side: result.quote.side, pool: approvedPool, feed,
        tokenLimitRaw: String(limit), oracleExpectedRaw: String(expected) });
    }
  }

  let clock = Number((await rpc.getBlock()).timestamp) * 1000;
  const backend = database ? createPostgresStore(database, "copy-fork-" + Date.now()) : createMemoryStore(() => clock);
  const store = { ...backend, read: async (key: string) => ({ ...await backend.read(key), time: clock }) };
  const accounts = createTradingAccounts(store);
  const strategies = createStrategies(store);
  const journal = createCopyJournal(store);
  const anchor = await rpc.getBlock({ blockNumber: baseForkBlock });
  assert(anchor.hash);
  assert.equal(await rpc.readContract({ address: identityRegistry, abi: identityRegistryAbi, functionName: "getAgentWallet",
    args: [BigInt(leaderAgentId)], blockHash: anchor.hash, requireCanonical: true }), leader);
  // Resume from the real fork anchor. There are no local source events before this block.
  const checkpoint: Monitor = { agentId: leaderAgentId, from: Number(baseForkBlock) + 1, through: Number(baseForkBlock),
    blockHash: anchor.hash, checkedAt: clock, status: "checked", trades: [], positions: null };
  assert(await store.swap("copy-monitor:" + leader.toLowerCase(), null, JSON.stringify(checkpoint)));
  const [account, other] = await Promise.all([accounts.bind(mainOwner, rpc), accounts.bind(otherOwner, rpc)]);
  assert.notEqual(account.address, other.address);
  const prepare = executor && policySender(executor, policy, account.address, true);
  const execution: CopyTransport = prepare ? { rpc, prepare } : fork;
  if (executor) console.log("Dedicated fork executor", relay, "signing chain", signingForkChain);
  for (const { owner, address } of [account, other]) {
    const setup = await accounts.prepare(owner, rpc, "setup", null);
    assert.equal(setup.account, address);
    await mined(owner, setup.to, setup.data);
  }
  async function seedUsdc(wallet: Address, amount: bigint) {
    for (let index = 0; index < 32; index++) {
      const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [wallet, BigInt(index)]));
      const before = await rpc.getStorageAt({ address: USDC, slot });
      await rawLocal("anvil_setStorageAt", USDC, slot, numberToHex(amount, { size: 32 }));
      if (await balance(USDC, wallet) === amount) return;
      await rawLocal("anvil_setStorageAt", USDC, slot, before ?? numberToHex(0, { size: 32 }));
    }
    throw new Error("Synthetic USDC balance slot was not found.");
  }
  await seedUsdc(mainOwner, pilotFunding);
  await seedUsdc(leader, raw(20));
  assert.equal(await balance(USDC, account.address), zero);
  await assert.rejects(accounts.prepare(mainOwner, rpc, "fund", "1.000001"), /exceeds/);
  const deposit = await accounts.prepare(mainOwner, rpc, "fund", "1");
  assert.equal(deposit.from, mainOwner);
  assert.equal(deposit.account, account.address);
  const funding = await mined(deposit.from, deposit.to, deposit.data);
  await mineFinality();
  assert.deepEqual(await accounts.verifyFunding(mainOwner, funding.transactionHash, rpc),
    { hash: funding.transactionHash, amountRaw: String(pilotFunding), state: "confirmed" });
  await assert.rejects(accounts.verifyFunding(otherOwner, funding.transactionHash, rpc), /No matching/);
  assert.equal(await balance(USDC, account.address), pilotFunding);
  console.log("Funding settled", funding.transactionHash);

  const expiry = (await rpc.getBlock()).timestamp + BigInt(executor ? 3600 : 950);
  const install = async (wallet: typeof account, executor: Address) => {
    const request = forkAuthorizationRequest(wallet, policy, { executor, perOrder: pilotOrderCap, total: pilotTurnoverCap, expiry });
    return mined(request.from, request.to, request.data);
  };
  const authorization = await install(account, relay);
  await install(other, otherRelay);
  assert.equal((await readGrant(account.address))[0], relay);
  assert.equal(await rpc.readContract({ address: account.address, abi: accountAbi, functionName: "ownerCount" }), BigInt(2));
  assert.equal(await rpc.readContract({ address: account.address, abi: accountAbi, functionName: "isOwnerAddress", args: [relay] }), false);
  console.log("Authorization settled", authorization.transactionHash);

  clock = Number((await rpc.getBlock()).timestamp) * 1000;
  const config = { trader: leader.toLowerCase(), allocationRaw: String(pilotTurnoverCap), tradeLimitRaw: String(pilotOrderCap) };
  await strategies.change(mainOwner, { revision: 0, settings: config });
  assert(await strategies.change(mainOwner, { revision: 1, action: "monitor" }));

  if (process.argv.includes("--grant-replacement-only")) {
    const initial = await readGrant(account.address);
    const block = await rpc.getBlock();
    const quoted = await marketQuote(token, pilotOrderCap, false, Number(block.timestamp));
    assert("quote" in quoted, JSON.stringify(quoted));
    const plan = { token, sell: false, usdc: pilotOrderCap, tokenLimit: BigInt(quoted.quote.tokenLimitRaw),
      deadline: BigInt(quoted.quote.expiresAt), sourceHash: numberToHex(321, { size: 32 }), sourceLogIndex: 1 };
    const trade = (grantVersion: bigint) => encodeFunctionData({ abi: forkPolicyAbi, functionName: "trade",
      args: [account.address, { ...plan, grantVersion }] });
    const original = trade(initial[5]);
    await rpc.call({ account: relay, to: policy, data: original });
    const beforeFunds = await balance(USDC, account.address);
    const unauthorized = keccak256(new TextEncoder().encode("Unauthorized()")).slice(0, 10);
    const rejectsOriginal = () => assert.rejects(rpc.call({ account: relay, to: policy, data: original }),
      error => String((error as { details?: string }).details).includes(unauthorized));
    await mined(mainOwner, account.address, encodeFunctionData({ abi: accountAbi, functionName: "removeOwnerAtIndex",
      args: [BigInt(1), accountOwnerBytes(policy)] }));
    await rejectsOriginal();
    await mined(mainOwner, account.address, encodeFunctionData({ abi: walletWrite, functionName: "addOwnerAddress", args: [policy] }));
    assert.deepEqual(await readGrant(account.address), initial);
    await rejectsOriginal();

    const revoke = forkAuthorizationRequest(account, policy);
    await mined(revoke.from, revoke.to, revoke.data);
    const grantTo = (executor: Address) => encodeFunctionData({ abi: accountAbi, functionName: "execute", args: [policy, zero,
      encodeFunctionData({ abi: forkPolicyAbi, functionName: "authorize", args: [executor, pilotOrderCap, pilotTurnoverCap, expiry] }),
    ] });
    const invalidGrant = keccak256(new TextEncoder().encode("InvalidGrant()")).slice(0, 10);
    await assert.rejects(rpc.call({ account: mainOwner, to: account.address, data: grantTo(mainOwner) }),
      error => String((error as { details?: string }).details).includes(invalidGrant));
    await mined(mainOwner, account.address, grantTo(relay));
    const current = await readGrant(account.address);
    assert.equal(current[5], initial[5] + BigInt(1));
    await rejectsOriginal();
    await mined(relay, policy, original, "reverted");
    assert.equal(await balance(USDC, account.address), beforeFunds);
    assert.equal((await readGrant(account.address))[4], zero);
    await rpc.call({ account: relay, to: policy, data: trade(current[5]) });
    console.log("Original grant order rejected after owner reinstallation and grant replacement. Current grant order passed simulation.");
    return;
  }

  async function settleSource(sell: boolean, amount: bigint): Promise<{ trade: SourceTrade; monitor: Monitor }> {
    const quoted = await marketQuote(token, amount, sell, Number((await rpc.getBlock()).timestamp));
    assert("quote" in quoted, JSON.stringify(quoted));
    const q = quoted.quote;
    const limit = BigInt(q.tokenLimitRaw);
    await mined(leader, sell ? token : USDC, approve(sell ? limit : amount));
    const swap = { tokenIn: sell ? token : USDC, tokenOut: sell ? USDC : token, tickSpacing: 10, recipient: leader,
      deadline: BigInt(q.expiresAt), sqrtPriceLimitX96: zero };
    const settled = await mined(leader, router, sell
      ? encodeFunctionData({ abi: routerAbi, functionName: "exactOutputSingle",
        args: [{ ...swap, amountOut: amount, amountInMaximum: limit }] })
      : encodeFunctionData({ abi: routerAbi, functionName: "exactInputSingle",
        args: [{ ...swap, amountIn: amount, amountOutMinimum: limit }] }));
    await mineFinality();
    const observed = await monitorWallet(store, leader, leaderAgentId, rpc, AbortSignal.timeout(90_000));
    assert("monitor" in observed && observed.monitor?.status === "checked", JSON.stringify(observed));
    const trade = observed.monitor.trades.find(item => item.hash === settled.transactionHash);
    assert(trade && trade.side === (sell ? "SELL" : "BUY"), "Finalized source trade and identity");
    return { trade, monitor: observed.monitor };
  }

  async function copy(sell: boolean, amount: bigint) {
    const source = await settleSource(sell, amount);
    const block = await rpc.getBlock();
    clock = Number(block.timestamp) * 1000;
    const context: Parameters<typeof processForkSignal>[3] = {
      now: () => clock, rpc,
      account: async (asset) => {
        if (executor) return pilotBalance(rpc, account, policy, relay, asset);
        const [grant, mapped, owned, count, implementation, cash, holding] = await Promise.all([
          readGrant(account.address), accounts.read(mainOwner),
          rpc.readContract({ address: account.address, abi: accountAbi, functionName: "isOwnerAddress", args: [policy] }),
          rpc.readContract({ address: account.address, abi: accountAbi, functionName: "ownerCount" }),
          rpc.readContract({ address: account.address, abi: walletWrite, functionName: "implementation" }),
          balance(USDC, account.address), balance(asset, account.address),
        ]);
        assert.equal(mapped?.account.address, account.address);
        assert(owned && count === BigInt(2) && implementation === accountImplementation && grant[0] === relay &&
          grant[1] > block.timestamp && grant[4] < grant[3]);
        return { state: "verified-policy", cash, holding };
      },
      quote: (asset, size, direction) => marketQuote(asset, size, direction, Number(block.timestamp)),
    };
    const inputs = { account, executor: relay, policy, strategies, journal };
    const nonceBefore = executor ? await rpc.getTransactionCount({ address: relay }) : null;
    await nextBlock();
    if (sell) {
      const loseResponse = async (submission: Promise<Hash>) => {
        const hash = await submission;
        assert.equal((await rpc.waitForTransactionReceipt({ hash, timeout: 15_000 })).status, "success");
        throw new Error("Simulated lost send response");
      };
      const interrupted: CopyTransport = execution.prepare ? { rpc, prepare: async (...args) => {
        const signed = await execution.prepare!(...args);
        return { hash: signed.hash, broadcast: () => loseResponse(signed.broadcast()) };
      } } : { rpc, send: (...args) => loseResponse(fork.send(...args)) };
      await assert.rejects(processForkSignal(interrupted, inputs, source.monitor, context), /lost send response/);
      const signal = "8453:" + source.trade.hash + ":" + source.trade.logIndex;
      assert.equal((await journal.read(mainOwner, signal))?.status, executor ? "submitted" : "awaiting-submission");
      await mineFinality();
    }
    const reopened = createCopyJournal(store);
    const step = await processForkSignal(execution, { ...inputs, journal: reopened }, source.monitor, context);
    assert(step?.decision.status === "eligible" && step.decision.quote, JSON.stringify(step));
    const { decision, order: submitted } = step;
    const order = { ...inputs, journal: reopened, decision, trade: source.trade };
    await assert.rejects(executeForkCopy(execution, { ...order, account: { ...account, address: other.address } }), /account mapping or executor/);
    assert(submitted?.status === "submitted" || submitted?.status === "confirmed", submitted?.status);
    const receipt = await rpc.waitForTransactionReceipt({ hash: submitted.hash, timeout: 15_000 });
    assert.equal(receipt.status, "success");
    if (executor) {
      const tx = await rpc.getTransaction({ hash: submitted.hash });
      assert("chainId" in tx);
      assert.equal(tx.chainId, signingForkChain);
      assert.equal(getAddress(tx.from), relay);
    }
    await mineFinality();
    const confirmed = await reopened.reconcile(mainOwner, decision.id, rpc);
    assert(confirmed?.status === "confirmed", confirmed?.status);
    const outcome = confirmed.outcome;
    assert(outcome.status === "confirmed", JSON.stringify(outcome));
    assert(BigInt(outcome.inputRaw) > zero && BigInt(outcome.outputRaw) > zero);
    assert.equal(await allowance(sell ? token : USDC, account.address), zero);
    const replay = await executeForkCopy(execution, order);
    assert(replay?.status === "confirmed" && replay.hash === submitted.hash);
    if (nonceBefore !== null) assert.equal(await rpc.getTransactionCount({ address: relay }), nonceBefore + 1);
    const [status] = await reopened.statuses(mainOwner, [decision.id]);
    assert.equal(status.settlement?.outputRaw, outcome.outputRaw);
    console.log(source.trade.side, "settled", { hash: submitted.hash, inputRaw: outcome.inputRaw, outputRaw: outcome.outputRaw });
    return { decision, source, submitted };
  }

  const buy = await copy(false, raw(10));
  const sell = await copy(true, raw(8));
  const fills = await journal.confirmed(mainOwner, [buy.decision.id, sell.decision.id]);
  assert.equal(fills.length, 2);
  assert.deepEqual(await proveRealizedCopyPnl(rpc, other.address, fills), []);
  assert.deepEqual(await proveRealizedCopyPnl(rpc, account.address, fills.slice(1)), []);
  const pnl = await proveRealizedCopyPnl(rpc, account.address, fills);
  const basis = BigInt(fills[0].outcome.inputRaw) * BigInt(fills[1].outcome.inputRaw) / BigInt(fills[0].outcome.outputRaw);
  assert.deepEqual(pnl, [{ token, symbol: "NVDAc", usdcRaw: String(BigInt(fills[1].outcome.outputRaw) - basis),
    through: fills[1].outcome.blockNumber }]);
  console.log("Realized NVDAc PnL before gas", pnl[0].usdcRaw, "raw USDC");
  assert.equal((await readGrant(other.address))[4], zero);
  const logIndex = buy.source.trade.logIndex;
  const buyHash = buy.source.trade.hash as Hash;
  const used = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint32" }], [buyHash, logIndex]));
  assert(await rpc.readContract({ address: policy, abi: forkPolicyAbi, functionName: "used", args: [account.address, used] }));
  assert.equal(await rpc.readContract({ address: policy, abi: forkPolicyAbi, functionName: "used", args: [other.address, used] }), false);

  const newOrder = { token, sell: false, usdc: BigInt(1), tokenLimit: BigInt(1),
    deadline: (await rpc.getBlock()).timestamp + BigInt(50), sourceHash: numberToHex(321, { size: 32 }), sourceLogIndex: 1,
    grantVersion: (await readGrant(account.address))[5] };
  const tradeData = (patch: Partial<typeof newOrder> = {}, wallet = account.address) =>
    encodeFunctionData({ abi: forkPolicyAbi, functionName: "trade", args: [wallet, { ...newOrder, ...patch }] });
  async function reject(label: string, data: Hex, sender = relay, destination = policy, contractError?: string) {
    if (contractError) {
      const expected = abi.find(item => item.type === "error" && item.name === contractError);
      assert(expected && expected.type === "error");
      const selector = keccak256(new TextEncoder().encode(contractError + "()")).slice(0, 10);
      await assert.rejects(rpc.call({ account: sender, to: destination, data }), error =>
        String((error as { details?: string }).details).includes(selector) || String(error).includes(contractError));
    }
    await mined(sender, destination, data, "reverted");
    console.log("Rejected:", label);
  }
  for (const asset of copyReleaseAssets.filter(item => item.address !== token)) {
    for (const sell of [false, true]) {
      await reject(`${asset.symbol} ${sell ? "SELL" : "BUY"}`, tradeData({ token: asset.address, sell }), relay, policy, "InvalidMarket");
    }
  }
  const rawTransfer = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [relay, raw(1)] });
  const arbitrary = (target: Address, data: Hex) => encodeFunctionData({ abi: accountAbi, functionName: "execute", args: [target, zero, data] });
  await reject("arbitrary transfer / recipient", arbitrary(USDC, rawTransfer), relay, account.address);
  await reject("arbitrary router / calldata", arbitrary(aerodromeSlipstream[0].router, "0x"), relay, account.address);
  await reject("generic call to the policy", arbitrary(USDC, rawTransfer));
  const wrapper = encodeAbiParameters([{ type: "tuple", components: [{ type: "uint256", name: "ownerIndex" },
    { type: "bytes", name: "signatureData" }] }], [{ ownerIndex: BigInt(1), signatureData: "0x" }]);
  assert.notEqual(await rpc.readContract({ address: account.address, abi: walletWrite,
    functionName: "isValidSignature", args: [buyHash, wrapper] }), "0x1626ba7e");
  await reject("per-order cap", tradeData({ usdc: pilotOrderCap + BigInt(1) }), relay, policy, "BudgetExceeded");
  const grant = await readGrant(account.address);
  await reject("cumulative cap", tradeData({ usdc: grant[3] - grant[4] + BigInt(1) }), relay, policy, "BudgetExceeded");
  await reject("duplicate source event", tradeData({ sourceHash: buyHash, sourceLogIndex: logIndex }), relay, policy, "Duplicate");
  await reject("different wallet", tradeData({}, other.address), relay, policy, "Unauthorized");
  await reject("different executor", tradeData(), otherRelay, policy, "Unauthorized");
  await reject("adverse SELL token limit", tradeData({ sell: true, tokenLimit: BigInt(10_000_000) }), relay, policy, "PriceLimit");
  assert.deepEqual(await readGrant(account.address), grant);

  clock = Number((await rpc.getBlock()).timestamp) * 1000;
  assert(await strategies.change(mainOwner, { revision: 2, action: "pause" }));
  await assert.rejects(executeForkCopy(fork, { account, executor: relay, policy, strategies, journal, trade: buy.source.trade,
    decision: buy.decision }), /paused, stopped/);
  assert(await strategies.change(mainOwner, { revision: 3, action: "stop" }));
  await assert.rejects(executeForkCopy(fork, { account, executor: relay, policy, strategies, journal, trade: sell.source.trade,
    decision: sell.decision }), /paused, stopped/);
  console.log("Stopped strategy rejected before submission.");
  const revoke = forkAuthorizationRequest(account, policy);
  const revocation = await mined(revoke.from, revoke.to, revoke.data);
  console.log("Revocation settled", revocation.transactionHash);
  await reject("revoked grant", tradeData(), relay, policy, "Unauthorized");

  const cash = await balance(USDC, account.address);
  assert(cash > zero);
  const withdrawal = buildAccountRequest(account, "withdraw", cash);
  const before = await balance(USDC, mainOwner);
  const withdrawn = await mined(mainOwner, withdrawal.to, withdrawal.data);
  console.log("Withdrawal settled", withdrawn.transactionHash);
  assert.equal(await balance(USDC, mainOwner), before + cash);
  assert.equal(await balance(USDC, account.address), zero);
  const holding = await balance(token, account.address);
  assert(holding > zero);
  const beforeToken = await balance(token, mainOwner);
  const stockWithdrawal = await mined(mainOwner, account.address, withdrawalCalldata(mainOwner, token, holding));
  assert.equal(await balance(token, mainOwner), beforeToken + holding);
  assert.equal(await balance(token, account.address), zero);
  console.log("B20 withdrawal settled", stockWithdrawal.transactionHash);
  await mined(mainOwner, account.address, encodeFunctionData({ abi: accountAbi, functionName: "removeOwnerAtIndex",
    args: [BigInt(1), accountOwnerBytes(policy)] }));
  assert.equal(await rpc.readContract({ address: account.address, abi: accountAbi, functionName: "ownerCount" }), BigInt(1));
  console.log("Primary wallet revoked, withdrew USDC and removed the module directly.");

  await rawLocal("evm_setNextBlockTimestamp", Number(expiry));
  await rawLocal("anvil_mine", "0x1", "0x1");
  await reject("expired grant", tradeData({ deadline: expiry + BigInt(10) }, other.address), otherRelay, policy, "Expired");
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => database?.end());
