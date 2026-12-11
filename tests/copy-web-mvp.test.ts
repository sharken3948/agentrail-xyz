import test from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, getAddress, keccak256, numberToHex, zeroAddress, type Address, type Hex } from "viem";
import artifact from "../contracts/B20CopyPolicy.artifact.json";
import { settlement } from "../lib/b20/venues";
import { copyExecutionFee, deployedCopyPolicy } from "../lib/b20/copy-release";
import type { createBaseRpc } from "../lib/base/rpc";
import { accountAbi, accountFactoryArgs, accountImplementation, accountOwnerBytes, buildAccountRequest, buildPolicyRequest,
  fundingAbi, grantAbi, grantDurations, grantExecutionFee, grantOrderLimit, matchesOwnerRequest, ownerRequestId, parseGrantDuration,
  pilotDuration, walletBatchAbi } from "../lib/copy-trading/account-model";
import { createOwnerReceipts } from "../lib/copy-trading/owner-receipts";
import { liveGrant, prepareOwnerPolicy, readOwnerPolicy } from "../lib/copy-trading/owner-policy";
import { policyIsOnlyExtraOwner, prepareFunding } from "../lib/copy-trading/account-funding";
import { grantControls } from "../lib/copy-trading/grant-controls";
import { allocationWithinPilot, copySteps, demoAgent, exactUsdc, grantDefaults, grantFundingNeed, isDemoAgent, lastSourceTradeAt, provenCopyReceipts, startBlockedReason } from "../lib/copy-trading/copy-guide";
import { createStrategies } from "../lib/copy-trading/strategies";
import { copyWebEnabled, copyWorkerIdentity, createWorkerLifecycle, guardOwnerExecution, queueOwnerExecution } from "../lib/copy-trading/worker-lifecycle";
import { createMemoryStore } from "../lib/storage/atomic";
import { copyProductionStorageAllowed, type DeploymentConfig } from "../lib/storage/deployment";

const owner = "0x0000000000000000000000000000000000001000";
const other = "0x0000000000000000000000000000000000001111";
const account = { owner, address: "0x0000000000000000000000000000000000002000" } as const;
const blockHash = numberToHex(2, { size: 32 });
const hash = numberToHex(3, { size: 32 });
const settings = { trader: other, allocationRaw: "750000", tradeLimitRaw: "600000" };
const time = 1_800_000_000;
const draft = { ...settings, status: "draft", updatedAt: time * 1000, revision: 1 } as const;

function chain() {
  const state = {
    bytecode: artifact.deployedBytecode, owner: true, installed: false, thirdOwner: false, executorOwner: false,
    grant: [zeroAddress, BigInt(0), BigInt(0), BigInt(0), BigInt(0), BigInt(0)] as [Address, bigint, bigint, bigint, bigint, bigint],
    finalized: false, status: "success", blockHash, logs: [] as unknown[],
    tx: { hash, from: owner as Address, to: account.address as Address, input: "0x", value: BigInt(0), blockHash, blockNumber: BigInt(2) },
  };
  const rpc = {
    getChainId: async () => 8453,
    getBlock: async ({ blockTag }: { blockTag?: string }) => ({
      hash: state.blockHash, timestamp: BigInt(time), number: BigInt(blockTag === "finalized" && !state.finalized ? 1 : 2),
    }),
    getStorageAt: async () => accountOwnerBytes(accountImplementation),
    getCode: async ({ address }: { address: Address }) => address === deployedCopyPolicy.address ? state.bytecode : "0x01",
    getTransaction: async () => state.tx,
    getTransactionReceipt: async () => ({ transactionHash: state.tx.hash, blockHash, blockNumber: BigInt(2), status: state.status, logs: state.logs }),
    call: async ({ account: caller }: { account: Address }) => { assert.equal(caller, owner); return {}; },
    simulateContract: async ({ functionName }: { functionName: string }) => ({ result: functionName === "transfer" }),
    readContract: async ({ functionName, args }: { functionName: string; args: unknown[] }) => {
      switch (functionName) {
        case "implementation": return accountImplementation;
        case "getAddress": return String(args[0]) === String(accountFactoryArgs(owner)[0]) ? account.address : other;
        case "balanceOf": return BigInt(1_000_000);
        case "ownerCount": return BigInt(1 + Number(state.installed) + Number(state.thirdOwner));
        case "isOwnerAddress": return args[0] === owner ? state.owner :
          args[0] === deployedCopyPolicy.address ? state.installed : state.executorOwner;
        case "grants": return state.grant;
        default: throw new Error("Unexpected read " + functionName);
      }
    },
  } as unknown as ReturnType<typeof createBaseRpc>;
  return { state, rpc };
}

test("owner-reviewed grant installs or reuses only the verified NVDAc policy and enforces the saved budget", async () => {
  const { state, rpc } = chain();
  assert.equal(keccak256(artifact.deployedBytecode as Hex), deployedCopyPolicy.runtimeHash);
  const terms = { perOrder: "0.6", total: "0.75" };
  const request = await prepareOwnerPolicy(rpc, account, "grant", draft, terms);
  // ceil(0.75 / 0.6) x 2 = 4 orders x 0.01 USDC; the default duration is one hour.
  assert.deepEqual(request.grant, { perOrderRaw: "600000", totalRaw: "750000", expiry: time + 3600, install: true, feeRaw: "40000" });
  const batch = decodeFunctionData({ abi: walletBatchAbi, data: request.data });
  assert.equal(batch.functionName, "executeBatch");
  assert.equal(batch.args[0].length, 3);
  const [install, grant, fee] = batch.args[0];
  assert.equal(fee.target, settlement.address);
  assert.deepEqual(decodeFunctionData({ abi: fundingAbi, data: fee.data }).args, [copyExecutionFee.recipient, BigInt(40000)]);
  assert.equal(install.target, account.address);
  assert.deepEqual(decodeFunctionData({ abi: walletBatchAbi, data: install.data }).args, [deployedCopyPolicy.address]);
  assert.deepEqual(decodeFunctionData({ abi: grantAbi, data: grant.data }).args,
    [deployedCopyPolicy.executor, BigInt(600000), BigInt(750000), BigInt(time + 3600)]);
  assert(!matchesOwnerRequest(request, { ...request, to: other }));
  await assert.rejects(prepareOwnerPolicy(rpc, account, "grant", draft, { ...terms, total: "0.750001" }), /saved strategy/);
  await assert.rejects(prepareOwnerPolicy(rpc, account, "grant", draft, { ...terms, perOrder: "0.600001" }), /saved strategy/);
  await assert.rejects(prepareOwnerPolicy(rpc, account, "grant", { ...draft, status: "monitoring" }, terms), /Stop monitoring/);
  state.installed = true;
  state.grant = [deployedCopyPolicy.executor, BigInt(time + 3600), BigInt(600000), BigInt(750000), BigInt(0), BigInt(4)];
  assert.equal(liveGrant(await readOwnerPolicy(rpc, account), draft).grantVersion, "4");
  const renewal = await prepareOwnerPolicy(rpc, account, "grant", draft, terms);
  assert.equal(renewal.grant?.install, false);
  // A renewal also carries its fee, so it is a batch of authorize + fee transfer.
  const renewed = decodeFunctionData({ abi: walletBatchAbi, data: renewal.data });
  assert.equal(renewed.functionName, "executeBatch");
  assert.deepEqual(renewed.args[0].map(call => call.target), [deployedCopyPolicy.address, settlement.address]);
  state.thirdOwner = true;
  const unsafe = await readOwnerPolicy(rpc, account);
  assert.throws(() => liveGrant(unsafe, draft), /current NVDAc grant/);
  const revoke = await prepareOwnerPolicy(rpc, account, "revoke-grant");
  const decoded = decodeFunctionData({ abi: accountAbi, data: revoke.data });
  assert.equal(decoded.functionName, "execute");
  assert.equal(decoded.args[0], deployedCopyPolicy.address);
  assert.equal(decodeFunctionData({ abi: grantAbi, data: decoded.args[2] }).functionName, "revoke");
  state.owner = false;
  await assert.rejects(prepareOwnerPolicy(rpc, account, "revoke-grant"), /primary ownership/);
  state.owner = true;
  state.bytecode = "0x01";
  await assert.rejects(prepareOwnerPolicy(rpc, account, "revoke-grant"), /runtime/);
});

test("wallet-reviewed funding and revocation track exact owner transactions through finality", async () => {
  const { state, rpc } = chain();
  const store = createMemoryStore();
  const receipts = createOwnerReceipts(store);
  const request = buildAccountRequest(account, "fund", BigInt(500000));
  await receipts.remember(owner, request);
  // A newer preparation cannot replace the exact request being signed in a different tab.
  await receipts.remember(owner, buildAccountRequest(account, "fund", BigInt(750000)));
  const input = { action: request.action, hash, requestId: ownerRequestId(request) };
  await assert.rejects(receipts.track(other, input, rpc), /Prepare this wallet action/);
  state.tx = { ...state.tx, to: request.to, input: request.data };
  state.logs = [{
    address: settlement.address, transactionHash: hash, blockHash, removed: false,
    topics: encodeEventTopics({ abi: fundingAbi, eventName: "Transfer", args: { from: owner, to: account.address } }),
    data: encodeAbiParameters([{ type: "uint256" }], [BigInt(500000)]),
  }];
  assert.equal((await receipts.track(owner, input, rpc)).state, "pending");
  await assert.rejects(receipts.remember(owner, buildAccountRequest(account, "fund", BigInt(750000))), /awaiting Base finality/);
  await receipts.remember(owner, buildAccountRequest(account, "withdraw", BigInt(1000)));
  state.finalized = true;
  state.blockHash = numberToHex(666, { size: 32 });
  await receipts.refresh(owner, rpc);
  assert.equal((await receipts.list(owner))[0].state, "pending");
  state.blockHash = blockHash;
  await receipts.refresh(owner, rpc);
  assert.equal((await receipts.list(owner))[0].state, "confirmed");
  const revoke = buildPolicyRequest(account);
  await receipts.remember(owner, revoke);
  const revokeHash = numberToHex(4, { size: 32 });
  state.tx = { ...state.tx, hash: revokeHash, to: revoke.to, input: revoke.data, from: other };
  assert.equal((await receipts.track(owner, { action: revoke.action, hash: revokeHash, requestId: ownerRequestId(revoke) }, rpc)).state, "failed");
});

test("one unavailable historical receipt does not block independent finalized receipts", async () => {
  const { state, rpc } = chain();
  const store = createMemoryStore();
  const receipts = createOwnerReceipts(store);
  const pendingHash = numberToHex(92, { size: 32 });
  const request = buildAccountRequest(account, "fund", BigInt(5000));
  await store.swap("copy-owner-receipts:v1:" + owner.toLowerCase(), null, JSON.stringify({ prepared: [], entries: [
    { action: "fund", hash: pendingHash, state: "pending", request },
    { action: "fund", hash, state: "pending", request },
  ] }));
  state.finalized = true;
  state.tx = { ...state.tx, to: request.to, input: request.data };
  state.logs = [{ address: settlement.address, transactionHash: hash, blockHash, removed: false,
    topics: encodeEventTopics({ abi: fundingAbi, eventName: "Transfer", args: { from: owner, to: account.address } }),
    data: encodeAbiParameters([{ type: "uint256" }], [BigInt(5000)]) }];
  const provider = { ...rpc, async getTransaction(input: { hash: string }) {
    if (input.hash === pendingHash) throw new Error("RPC unavailable for this hash");
    return rpc.getTransaction({ hash });
  } } as typeof rpc;
  assert.equal(await receipts.refresh(owner, provider), true);
  assert.deepEqual((await receipts.list(owner)).map(item => item.state), ["pending", "confirmed"]);
});

test("the copy web gate opens on production only with the opt-in flag and the pinned production database", () => {
  const stagingRef = "a".repeat(20);
  const prodRef = "b".repeat(20);
  const runtime = (ref: string, host = "aws-0-eu-central-1") =>
    "postgresql://agentrail_runtime." + ref + ":pw@" + host + ".pooler.supabase.com:6543/postgres";
  const hosted = (namespace: string, url: string) => ({ kind: "hosted", database: { namespace, url } }) as DeploymentConfig;

  const prodConfig = hosted("prod-copy-mvp-fixture", runtime(prodRef));
  const prodBase = { AGENTRAIL_COPY_WEB: "1", AGENTRAIL_PRODUCTION_SUPABASE_REF: prodRef,
    AGENTRAIL_STAGING_SUPABASE_REF: stagingRef, VERCEL_ENV: "production" };
  const prodOn = { ...prodBase, AGENTRAIL_COPY_WEB_PRODUCTION: "1" };

  // Production, flag OFF -> disabled even with a correct production database.
  assert.equal(copyWebEnabled(prodConfig, prodBase), false);
  // Production, flag ON + prod- namespace + pinned prod ref -> enabled.
  assert.equal(copyProductionStorageAllowed(prodConfig, prodOn), true);
  assert.equal(copyWebEnabled(prodConfig, prodOn), true);
  // Production, staging namespace -> disabled (never reuse staging).
  assert.equal(copyWebEnabled(hosted("staging-copy", runtime(prodRef)), prodOn), false);
  // Production, prod- namespace but a staging-ref database credential -> disabled.
  assert.equal(copyWebEnabled(hosted("prod-copy-mvp-fixture", runtime(stagingRef)), prodOn), false);
  // Production, prod ref equal to staging ref -> disabled.
  assert.equal(copyProductionStorageAllowed(prodConfig, { ...prodOn, AGENTRAIL_STAGING_SUPABASE_REF: prodRef }), false);
  assert.equal(copyWebEnabled(prodConfig, { ...prodOn, AGENTRAIL_STAGING_SUPABASE_REF: prodRef }), false);

  // Preview is unchanged: staging namespace + staging ref enables it, and the production flag is irrelevant there.
  const previewConfig = hosted("staging-test", runtime(stagingRef, "aws-0-us-west-1"));
  const previewEnv = { AGENTRAIL_COPY_WEB: "1", AGENTRAIL_STAGING_SUPABASE_REF: stagingRef, VERCEL_ENV: "preview" };
  assert.equal(copyWebEnabled(previewConfig, previewEnv), true);
  assert.equal(copyWebEnabled(previewConfig, { ...previewEnv, AGENTRAIL_COPY_WEB_PRODUCTION: "1" }), true);
  // Preview with a prod- namespace stays on the staging rule and is disabled.
  assert.equal(copyWebEnabled(hosted("prod-copy-mvp-fixture", runtime(prodRef)), previewEnv), false);
});

test("worker readiness is build-scoped, Start isolates owners, and Stop closes the signing guard", async () => {
  let now = time * 1000;
  const store = createMemoryStore(() => now);
  const strategies = createStrategies(store);
  const lifecycle = createWorkerLifecycle(store);
  const pin = copyWorkerIdentity({ AGENTRAIL_COPY_WORKER_SHA256: "a".repeat(64) })!;
  const wrongPin = { ...pin, sha256: "b".repeat(64) };
  assert.equal(await lifecycle.ready(pin), false);
  const env = { AGENTRAIL_COPY_WEB: "1", AGENTRAIL_STAGING_SUPABASE_REF: "a".repeat(20) };
  const config = { kind: "hosted", database: { namespace: "staging-test",
    url: "postgresql://agentrail_runtime." + "a".repeat(20) + ":test@aws-0-us-west-1.pooler.supabase.com:6543/postgres" } } as DeploymentConfig;
  assert.equal(copyWebEnabled(config, env), true);
  assert.equal(copyWebEnabled(config, { ...env, VERCEL_TARGET_ENV: "production" }), false);
  await strategies.change(owner, { revision: 0, settings });
  const grant = { grantVersion: "8", expiresAt: now + 3600_000 };
  const starts = await Promise.all([0, 1].map(() => queueOwnerExecution(lifecycle, strategies, owner, 1, grant)));
  assert.equal(starts.filter(Boolean).length, 1);
  assert.equal((await strategies.read(owner))?.execution?.status, "queued");
  assert.equal(await strategies.read(other), null);
  assert.equal(await strategies.change(other, { action: "stop", revision: 2 }), null);
  await lifecycle.withLease(pin, async current => {
    assert.equal(await lifecycle.ready(pin), true);
    assert.equal(await lifecycle.ready(wrongPin), false);
    assert.equal(await lifecycle.withLease(pin, async () => assert.fail("Second executor lease")), false);
    assert.equal(await strategies.markExecution(owner, 2, "running"), true);
    await guardOwnerExecution(owner, 2, BigInt(8), current, strategies.read, () => now);
    await assert.rejects(guardOwnerExecution(owner, 2, BigInt(9), current, strategies.read, () => now), /changed/);
    await assert.rejects(guardOwnerExecution(other, 2, BigInt(8), current, strategies.read, () => now), /changed/);
    await strategies.change(owner, { action: "stop", revision: 2 });
    assert.equal((await strategies.read(owner))?.execution?.status, "stopping");
    await assert.rejects(guardOwnerExecution(owner, 2, BigInt(8), current, strategies.read, () => now), /changed/);
    assert.equal(await strategies.markExecution(owner, 2, "running"), false);
    assert.equal(await strategies.markExecution(owner, 2, "stopped"), true);
    await lifecycle.release(owner, 2);
  });
  assert.equal((await strategies.read(owner))?.execution?.status, "stopped");
  assert.deepEqual(await lifecycle.slots(), []);
  now += 181_000;
  assert.equal(await lifecycle.ready(pin), false);
});

test("finalized revoke requires the policy event and withdrawal requires the owner transfer", async () => {
  const { rpc, state } = chain();
  const receipts = createOwnerReceipts(createMemoryStore());
  const revocation = buildPolicyRequest(account);
  await receipts.remember(owner, revocation);
  state.tx = { ...state.tx, input: revocation.data };
  state.finalized = true;
  state.logs = [{ address: deployedCopyPolicy.address, transactionHash: hash, blockHash, removed: false,
    topics: encodeEventTopics({ abi: grantAbi, eventName: "Revoked", args: { wallet: account.address } }), data: "0x" }];
  assert.equal((await receipts.track(owner, { action: revocation.action, hash, requestId: ownerRequestId(revocation) }, rpc)).state, "revoked");

  const withdrawal = buildAccountRequest(account, "withdraw-nvdac", BigInt(100));
  await receipts.remember(owner, withdrawal);
  const withdrawalHash = numberToHex(5, { size: 32 });
  state.tx = { ...state.tx, hash: withdrawalHash, input: withdrawal.data };
  state.logs = [{ address: deployedCopyPolicy.token.address, transactionHash: withdrawalHash, blockHash, removed: false,
    topics: encodeEventTopics({ abi: fundingAbi, eventName: "Transfer", args: { from: account.address, to: owner } }),
    data: encodeAbiParameters([{ type: "uint256" }], [BigInt(100)]) }];
  assert.equal((await receipts.track(owner, { action: withdrawal.action, hash: withdrawalHash,
    requestId: ownerRequestId(withdrawal) }, rpc)).state, "confirmed");
});

test("execution fee: formula, cap and a single checksummed recipient", () => {
  assert.equal(copyExecutionFee.recipient, getAddress(copyExecutionFee.recipient));
  assert.equal(copyExecutionFee.perOrderRaw, BigInt(10_000));
  const usdc = (value: number) => BigInt(Math.round(value * 1e6));
  for (const [perOrder, total, orders] of [[0.005, 0.005, 2], [0.6, 0.75, 4], [1, 2, 4], [0.5, 2, 8], [0.1, 2, 10], [0.001, 2, 10]] as const) {
    assert.equal(grantOrderLimit(usdc(perOrder), usdc(total)), orders, `${perOrder}/${total}`);
    assert.equal(grantExecutionFee(usdc(perOrder), usdc(total)), BigInt(orders) * BigInt(10_000));
  }
  assert.equal(grantOrderLimit(BigInt(0), BigInt(1)), 0);
});

test("grant duration accepts only 1h, 6h, 12h or 24h and defaults to one hour", async () => {
  assert.equal(parseGrantDuration(undefined), "1h");
  for (const bad of ["3d", "7d", "30d", "1H", "2h", "", 3600, null]) assert.equal(parseGrantDuration(bad), null, String(bad));
  assert(Object.values(grantDurations).every(seconds => BigInt(seconds) <= pilotDuration));
  assert.equal(pilotDuration, BigInt(7 * 24 * 3600));
  const { rpc } = chain();
  const terms = { perOrder: "0.6", total: "0.75" };
  for (const [key, seconds] of Object.entries(grantDurations)) {
    const request = await prepareOwnerPolicy(rpc, account, "grant", draft, { ...terms, duration: key });
    assert.equal(request.grant?.expiry, time + seconds);
    const [, authorize] = decodeFunctionData({ abi: walletBatchAbi, data: request.data }).args[0] as readonly { data: Hex }[];
    assert.equal(decodeFunctionData({ abi: grantAbi, data: authorize.data }).args[3], BigInt(time + seconds));
  }
  for (const duration of ["7d", "30d", "1H", 3600]) {
    await assert.rejects(prepareOwnerPolicy(rpc, account, "grant", draft, { ...terms, duration }), /grant duration/);
  }
});

test("grant limits plus the execution fee stay within 2 USDC and the funded allocation", async () => {
  const { rpc } = chain();
  // 1 per order, 2 total: 4 orders x 0.01 = 0.04 fee, so 2.04 exceeds the 2 USDC turnover cap.
  const wide = { ...draft, allocationRaw: "2000000", tradeLimitRaw: "1000000" };
  await assert.rejects(prepareOwnerPolicy(rpc, account, "grant", wide, { perOrder: "1", total: "2" }), /within 2 USDC/);
  // The wallet holds 1 USDC: a 0.99 allocation plus a 0.04 fee does not fit.
  const tight = { ...draft, allocationRaw: "990000" };
  await assert.rejects(prepareOwnerPolicy(rpc, account, "grant", tight, { perOrder: "0.6", total: "0.75" }), /allocation plus the execution fee/);
});

test("grant checks accept the 7-day contract bound and reject anything longer", async () => {
  const { state, rpc } = chain();
  state.installed = true;
  state.grant = [deployedCopyPolicy.executor, BigInt(time + 7 * 24 * 3600), BigInt(600000), BigInt(750000), BigInt(0), BigInt(5)];
  assert.equal(liveGrant(await readOwnerPolicy(rpc, account), draft).grantVersion, "5");
  state.grant = [deployedCopyPolicy.executor, BigInt(time + 7 * 24 * 3600 + 1), BigInt(600000), BigInt(750000), BigInt(0), BigInt(5)];
  const tooLong = await readOwnerPolicy(rpc, account);
  assert.throws(() => liveGrant(tooLong, draft), /current NVDAc grant/);
});

test("a grant receipt is confirmed only with its exact fee transfer, and only then counts as paid", async () => {
  const { state, rpc } = chain();
  state.finalized = true;
  const store = createMemoryStore();
  const receipts = createOwnerReceipts(store);
  const terms = { perOrderRaw: "600000", totalRaw: "750000", expiry: time + 3600, install: true, feeRaw: "40000" };
  const request = buildPolicyRequest(account, terms);
  const paid = { expiry: BigInt(terms.expiry), perOrder: BigInt(600000), total: BigInt(750000) };
  const authorized = {
    address: deployedCopyPolicy.address, transactionHash: hash, blockHash, removed: false,
    topics: encodeEventTopics({ abi: grantAbi, eventName: "Authorized", args: { wallet: account.address, executor: deployedCopyPolicy.executor } }),
    data: encodeAbiParameters([{ type: "uint64" }, { type: "uint64" }, { type: "uint64" }], [BigInt(terms.expiry), BigInt(600000), BigInt(750000)]),
  };
  const feeLog = (to: Address, value: bigint) => ({
    address: settlement.address, transactionHash: hash, blockHash, removed: false,
    topics: encodeEventTopics({ abi: fundingAbi, eventName: "Transfer", args: { from: account.address, to } }),
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  });
  state.tx = { ...state.tx, to: request.to, input: request.data };
  const track = async (logs: unknown[], txHash: Hex) => {
    await receipts.remember(owner, request);
    state.logs = (logs as object[]).map(log => ({ ...log, transactionHash: txHash }));
    state.tx = { ...state.tx, hash: txHash };
    return (await receipts.track(owner, { action: "grant", hash: txHash, requestId: ownerRequestId(request) }, rpc)).state;
  };
  assert.equal(await track([authorized], numberToHex(51, { size: 32 })), "failed");
  assert.equal(await track([authorized, feeLog(other, BigInt(40000))], numberToHex(52, { size: 32 })), "failed");
  assert.equal(await track([authorized, feeLog(copyExecutionFee.recipient, BigInt(39999))], numberToHex(53, { size: 32 })), "failed");
  assert.equal(await receipts.paidGrant(owner, paid), false);
  assert.equal(await track([authorized, feeLog(copyExecutionFee.recipient, BigInt(40000))], numberToHex(54, { size: 32 })), "confirmed");
  assert.equal(await receipts.paidGrant(owner, paid), true);
  assert.equal(await receipts.paidGrant(owner, { ...paid, expiry: paid.expiry + BigInt(1) }), false);
});

test("worker capacity is full only when every slot belongs to another owner", async () => {
  const lifecycle = createWorkerLifecycle(createMemoryStore());
  const owners = [1, 2, 3, 4].map(index => numberToHex(index, { size: 20 }) as Address);
  for (const [index, item] of owners.entries()) {
    assert.equal(await lifecycle.full(owner), false);
    assert(await lifecycle.reserve(item, index + 1));
  }
  assert.equal(await lifecycle.full(owner), true);
  assert.equal(await lifecycle.full(owners[0]), false);
  assert.equal(await lifecycle.reserve(owner, 9), false);
});

test("Explore Traders lists agent 1233431 only from a verified finalized monitor", async () => {
  const { monitoredTrader, verifiedAgents } = await import("../lib/copy-trading/traders");
  const agent = verifiedAgents.find(item => item.agentId === "1233431");
  assert.equal(agent?.wallet, "0x76c845aa82a99ec2d7799645b13963ddfcd43940");
  const trade = (side: "BUY" | "SELL", usdcRaw: string) => ({ hash: "0x01", logIndex: 0, block: 1, timestamp: 1, side, token: "0x02",
    symbol: "NVDAc", usdcRaw, assetRaw: "1" });
  const monitor = { agentId: "1233431", from: 1, through: 2, blockHash: hash, checkedAt: 0, status: "checked" as const, positions: null,
    trades: [trade("BUY", "10000"), trade("SELL", "5000")] };
  assert.deepEqual(monitoredTrader(agent!.wallet, agent!.agentId, monitor), {
    wallet: agent!.wallet, agentIds: ["1233431"], label: "Verified ERC-8004 agent #1233431", trades: 2, volumeRaw: "15000",
    realizedRaw: null, pricedSales: 0, sells: 1, assets: ["NVDAc"] });
  assert.equal(monitoredTrader(agent!.wallet, agent!.agentId, null), null);
  assert.equal(monitoredTrader(agent!.wallet, agent!.agentId, { ...monitor, agentId: "1" }), null);
  assert.equal(monitoredTrader(agent!.wallet, agent!.agentId, { ...monitor, status: "gap" }), null);
  assert.equal(monitoredTrader(agent!.wallet, agent!.agentId, { ...monitor, trades: [] }), null);
});

test("pending-state polling runs every 20s while visible, pauses when hidden, and stops on cleanup", async () => {
  const { pollWhileVisible, pendingPollMs } = await import("../lib/copy-trading/browser-poll");
  assert(pendingPollMs >= 20_000 && pendingPollMs <= 30_000);
  const listeners = new Map<string, () => void>();
  const timers = new Map<number, () => void>();
  let next = 0, runs = 0;
  const doc = { visibilityState: "visible" as DocumentVisibilityState,
    addEventListener: (name: string, fn: () => void) => listeners.set("doc:" + name, fn),
    removeEventListener: (name: string) => listeners.delete("doc:" + name) };
  const win = { setInterval: (fn: () => void, ms: number) => { assert.equal(ms, pendingPollMs); timers.set(++next, fn); return next; },
    clearInterval: (id: number) => timers.delete(id),
    addEventListener: (name: string, fn: () => void) => listeners.set("win:" + name, fn),
    removeEventListener: (name: string) => listeners.delete("win:" + name) };
  const stop = pollWhileVisible(() => runs++, undefined, { document: doc, window: win } as never);
  assert.equal(timers.size, 1);
  [...timers.values()][0]();
  assert.equal(runs, 1);
  doc.visibilityState = "hidden";
  listeners.get("doc:visibilitychange")!();
  assert.equal(timers.size, 0, "hidden tab stops the interval");
  listeners.get("win:focus")!();
  assert.equal(runs, 1, "no refresh while hidden");
  doc.visibilityState = "visible";
  listeners.get("doc:visibilitychange")!();
  assert.equal(runs, 2, "becoming visible refreshes at once");
  assert.equal(timers.size, 1);
  stop();
  assert.equal(timers.size, 0);
  assert.equal(listeners.size, 0);
});

test("funding is allowed for the sole owner or owner plus the verified copy policy, and refused with any unknown owner", async () => {
  const { state, rpc } = chain();
  const fund = await prepareFunding(rpc, account, "0.005");
  assert.equal(fund.to, settlement.address);
  assert.deepEqual(decodeFunctionData({ abi: fundingAbi, data: fund.data }).args, [account.address, BigInt(5000)]);
  // A grant leaves the policy installed as a second owner, also after the grant expires.
  state.installed = true;
  state.grant = [deployedCopyPolicy.executor, BigInt(time - 60), BigInt(50000), BigInt(50000), BigInt(0), BigInt(4)];
  const withPolicy = await prepareFunding(rpc, account, "0.005");
  assert.deepEqual(decodeFunctionData({ abi: fundingAbi, data: withPolicy.data }).args, [account.address, BigInt(5000)]);
  await assert.rejects(prepareFunding(rpc, account, "1.000001"), /exceeds/);
  state.thirdOwner = true;
  await assert.rejects(prepareFunding(rpc, account, "0.005"), /no owners other than the verified copy policy/);
  state.thirdOwner = false;
  state.executorOwner = true;
  await assert.rejects(prepareFunding(rpc, account, "0.005"), /no owners other than the verified copy policy/);
  state.executorOwner = false;
  state.installed = false;
  state.thirdOwner = true;
  await assert.rejects(prepareFunding(rpc, account, "0.005"), /no owners other than the verified copy policy/);
});

test("an expired grant shows Renew grant as the primary action and hides revoke", () => {
  const expired = grantControls("expired", { owned: true, grantEnabled: true });
  assert.equal(expired.showGrant, true);
  assert.equal(expired.grantLabel, "Renew grant");
  assert.equal(expired.grantPrimary, true);
  assert.equal(expired.showRevoke, false);
  assert.equal(expired.renewUnavailable, false);
  const active = grantControls("confirmed", { owned: true, grantEnabled: true });
  assert.equal(active.grantLabel, "Authorize NVDAc copying");
  assert.equal(active.grantPrimary, false);
  assert.equal(active.showRevoke, true);
  assert.equal(grantControls("expired", { owned: true, grantEnabled: false }).renewUnavailable, true);
  assert.equal(grantControls("expired", { owned: false, grantEnabled: true }).showGrant, false);
});

test("the start checklist walks Save, Create Smart Wallet, Fund, Authorize, Finalizing and Start from live account state", () => {
  const strategy = { allocationRaw: "50000", tradeLimitRaw: "50000" };
  const current = (steps: ReturnType<typeof copySteps>) => steps.find(step => step.state === "current");
  assert.equal(current(copySteps({ strategy: null, grantPending: false, running: false }))?.key, "save");
  // No Smart Wallet yet (or not deployed): Create comes right after Save, before Fund.
  assert.equal(current(copySteps({ strategy, balanceRaw: "0", grantPending: false, running: false, account: "missing" }))?.key, "create");
  assert.equal(current(copySteps({ strategy, balanceRaw: "0", grantPending: false, running: false, account: "setup-required" }))?.key, "create");
  assert.equal(current(copySteps({ strategy, balanceRaw: "0", grantPending: false, running: false, account: "ready" }))?.key, "fund");
  // 0.065 USDC with an expired grant: the next grant needs 0.05 + 0.02 fee.
  const short = copySteps({ strategy, balanceRaw: "65000", grantState: "expired", grantPending: false, running: false });
  assert.equal(current(short)?.key, "fund");
  assert.equal(current(short)?.label, "Fund at least 0.07 USDC");
  const renew = copySteps({ strategy, balanceRaw: "70000", grantState: "expired", grantPending: false, running: false });
  assert.equal(current(renew)?.key, "authorize");
  assert.equal(current(renew)?.label, "Renew grant");
  // After signing, the fee has left the wallet: 0.05 remaining is enough, and the grant is finalizing.
  const pending = copySteps({ strategy, balanceRaw: "50000", grantState: "expired", grantPending: true, running: false });
  assert.equal(current(pending)?.key, "finalize");
  assert.equal(current(pending)?.detail, "Grant finalizing, about 15 minutes.");
  assert.equal(current(copySteps({ strategy, balanceRaw: "50000", grantState: "confirmed", grantPending: false, running: false }))?.key, "start");
  assert.equal(current(copySteps({ strategy, balanceRaw: "0", grantState: "confirmed", grantPending: false, running: false }))?.key, "fund");
  assert(copySteps({ strategy, balanceRaw: "0", grantState: "confirmed", grantPending: false, running: true }).every(step => step.state === "done"));
});

test("pilot allocation cap, grant prefill and the funding need follow the 2 USDC grant limit", () => {
  assert.equal(allocationWithinPilot("2000000"), true);
  assert.equal(allocationWithinPilot("2000001"), false);
  assert.deepEqual(grantDefaults("50000", "50000"), { perOrder: "0.05", total: "0.05" });
  assert.deepEqual(grantDefaults("5000000", "3000000"), { perOrder: "1", total: "2" });
  assert.deepEqual(grantFundingNeed("50000", "50000"), { feeRaw: BigInt(20000), neededRaw: BigInt(70000) });
  assert.deepEqual(grantFundingNeed("50000", "25000"), { feeRaw: BigInt(40000), neededRaw: BigInt(90000) });
  assert.equal(lastSourceTradeAt([{ timestamp: 10 }, { timestamp: 30 }, { timestamp: 20 }]), 30_000);
  assert.equal(lastSourceTradeAt([]), null);
});

test("the demo agent is recognized and its proven copy receipts are full Base transaction hashes", () => {
  assert(isDemoAgent(getAddress(demoAgent.wallet)));
  assert.equal(isDemoAgent(other), false);
  assert.deepEqual(provenCopyReceipts.map(receipt => receipt.side), ["BUY", "SELL"]);
  assert(provenCopyReceipts.every(receipt => /^0x[0-9a-f]{64}$/.test(receipt.hash)));
});

test("Wallet & Account says Copy policy installed only when the verified policy is the sole extra owner", async () => {
  const { state, rpc } = chain();
  assert.equal(await policyIsOnlyExtraOwner(rpc, account), false);
  state.installed = true;
  assert.equal(await policyIsOnlyExtraOwner(rpc, account), true);
  state.thirdOwner = true;
  assert.equal(await policyIsOnlyExtraOwner(rpc, account), false);
  state.thirdOwner = false;
  state.executorOwner = true;
  assert.equal(await policyIsOnlyExtraOwner(rpc, account), false);
  state.executorOwner = false;
  state.owner = false;
  assert.equal(await policyIsOnlyExtraOwner(rpc, account), false);
});

test("user USDC amounts keep full precision instead of rounding to two decimals", () => {
  assert.equal(exactUsdc("75000"), "0.075");
  assert.equal(exactUsdc("900060"), "0.90006");
  assert.equal(exactUsdc("9000"), "0.009");
  assert.equal(exactUsdc("2000000"), "2");
  assert.equal(exactUsdc(BigInt(1)), "0.000001");
});

test("Start stays disabled with a reason until save, fund and a confirmed unexpired grant are done", () => {
  const strategy = { allocationRaw: "50000", tradeLimitRaw: "50000" };
  assert.equal(startBlockedReason(null), "Checking your account…");
  assert.equal(startBlockedReason(copySteps({ strategy: null, grantPending: false, running: false })), "Save your strategy first.");
  assert.equal(startBlockedReason(copySteps({ strategy, balanceRaw: "75000", grantState: "missing", grantPending: false, running: false, account: "setup-required" })),
    "Create your Smart Wallet first.");
  assert.equal(startBlockedReason(copySteps({ strategy, balanceRaw: "65000", grantState: "expired", grantPending: false, running: false })),
    "Fund at least 0.07 USDC first.");
  assert.equal(startBlockedReason(copySteps({ strategy, balanceRaw: "75000", grantState: "expired", grantPending: false, running: false })),
    "Renew the expired grant first.");
  assert.equal(startBlockedReason(copySteps({ strategy, balanceRaw: "75000", grantState: "missing", grantPending: false, running: false })),
    "Authorize NVDAc copying first.");
  assert.equal(startBlockedReason(copySteps({ strategy, balanceRaw: "55000", grantState: "expired", grantPending: true, running: false })),
    "Wait for the grant to finalize, about 15 minutes.");
  assert.equal(startBlockedReason(copySteps({ strategy, balanceRaw: "55000", grantState: "confirmed", grantPending: false, running: false })), null);
  assert.equal(startBlockedReason(copySteps({ strategy, balanceRaw: "40000", grantState: "confirmed", grantPending: false, running: false })),
    "Fund at least 0.05 USDC first.");
});

async function withFinality<T>(level: string | undefined, run: () => Promise<T> | T) {
  const previous = process.env.AGENTRAIL_FINALITY_LEVEL;
  if (level === undefined) delete process.env.AGENTRAIL_FINALITY_LEVEL; else process.env.AGENTRAIL_FINALITY_LEVEL = level;
  try { return await run(); } finally {
    if (previous === undefined) delete process.env.AGENTRAIL_FINALITY_LEVEL; else process.env.AGENTRAIL_FINALITY_LEVEL = previous;
  }
}

test("grant and fee receipts settle at the latest block in latest mode, only with status success", async () => {
  for (const level of [undefined, "latest"]) await withFinality(level, async () => {
    const { state, rpc } = chain();
    const receipts = createOwnerReceipts(createMemoryStore());
    const request = buildAccountRequest(account, "fund", BigInt(500000));
    await receipts.remember(owner, request);
    state.tx = { ...state.tx, to: request.to, input: request.data };
    state.logs = [{
      address: settlement.address, transactionHash: hash, blockHash, removed: false,
      topics: encodeEventTopics({ abi: fundingAbi, eventName: "Transfer", args: { from: owner, to: account.address } }),
      data: encodeAbiParameters([{ type: "uint256" }], [BigInt(500000)]),
    }];
    // The receipt exists in block 2 while the finalized head is still block 1.
    const input = { action: request.action, hash, requestId: ownerRequestId(request) };
    assert.equal((await receipts.track(owner, input, rpc)).state, level === "latest" ? "confirmed" : "pending");
    if (level !== "latest") await assert.rejects(receipts.remember(owner, request), /awaiting Base finality/);
  });
  await withFinality("latest", async () => {
    const { state, rpc } = chain();
    const receipts = createOwnerReceipts(createMemoryStore());
    const request = buildAccountRequest(account, "fund", BigInt(500000));
    await receipts.remember(owner, request);
    state.tx = { ...state.tx, to: request.to, input: request.data };
    state.status = "reverted";
    assert.equal((await receipts.track(owner, { action: request.action, hash, requestId: ownerRequestId(request) }, rpc)).state, "failed");
  });
});
