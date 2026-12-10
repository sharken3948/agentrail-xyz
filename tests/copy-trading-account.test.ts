import test from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, numberToHex, type Address, type Hex } from "viem";
import { settlement } from "../lib/b20/venues";
import { deployedCopyPolicy } from "../lib/b20/copy-release";
import { createMemoryStore } from "../lib/storage/atomic";
import { createTradingAccounts } from "../lib/copy-trading/accounts";
import { accountAbi, accountFactory, accountFactoryArgs, accountImplementation, accountOwnerBytes, accountRecovery, buildAccountRequest, factoryAbi, fundingAbi } from "../lib/copy-trading/account-model";
import type { createBaseRpc } from "../lib/base/rpc";

const alice = "0x0000000000000000000000000000000000000001";
const bob = "0x0000000000000000000000000000000000000002";
const aliceAccount = "0x0000000000000000000000000000000000000101";
const bobAccount = "0x0000000000000000000000000000000000000102";
const hash = numberToHex(3, { size: 32 });
const block = { number: BigInt(10), hash: numberToHex(10, { size: 32 }) };

function fixture() {
  const state = { chain: 8453, deployed: true, primary: BigInt(20_000_000), balance: BigInt(14_000_000), nvda: BigInt(3249), count: BigInt(1), owns: true,
    correctImplementation: true, simulationPasses: true, finalized: true, correctLog: true, receiptStatus: "success", receiptBlock: block.hash };
  const funding = buildAccountRequest({ owner: alice, address: aliceAccount }, "fund", BigInt(4_000_000));
  const calls: { account: Address; to: Address; data: Hex }[] = [];
  const usdcBalanceReads: Address[] = [];
  const rpc = {
    getChainId: async () => state.chain,
    getBlock: async ({ blockTag }: { blockTag?: string }) => blockTag === "finalized" && !state.finalized ? { ...block, number: BigInt(9) } : block,
    getCode: async () => state.deployed ? "0x01" : undefined,
    getStorageAt: async () => accountOwnerBytes(state.correctImplementation ? accountImplementation : bob),
    readContract: async ({ address, functionName, args, blockHash }: {
      address: Address; functionName: string; args: readonly unknown[]; blockHash: Hex;
    }) => {
      assert.equal(blockHash, block.hash);
      switch (functionName) {
        case "implementation": assert.equal(address, accountFactory); return accountImplementation;
        case "getAddress": return args[0]?.toString() === accountFactoryArgs(alice)[0].toString() ? aliceAccount : bobAccount;
        case "balanceOf": {
          if (address === deployedCopyPolicy.token.address) return state.nvda;
          usdcBalanceReads.push(args[0] as Address);
          return [alice, bob].includes(args[0] as string) ? state.primary : state.balance;
        }
        case "ownerCount": return state.count;
        case "isOwnerAddress": return state.owns;
        case "ownerAtIndex": return args[0] === BigInt(0) ? accountOwnerBytes(alice) : accountOwnerBytes(bob);
        default: throw new Error(functionName);
      }
    },
    simulateContract: async ({ functionName, account, blockHash, requireCanonical }: {
      functionName: string; account: Address; blockHash: Hex; requireCanonical: boolean;
    }) => {
      assert.equal(account, alice);
      assert.equal(blockHash, block.hash);
      assert.equal(requireCanonical, true);
      return { result: functionName === "createAccount" ? aliceAccount : state.simulationPasses };
    },
    call: async (request: typeof calls[number]) => { calls.push(request); },
    getTransaction: async () => ({ hash, from: alice, to: funding.to, input: funding.data, blockHash: block.hash, blockNumber: block.number, value: BigInt(0) }),
    getTransactionReceipt: async () => ({ transactionHash: hash, blockHash: state.receiptBlock, blockNumber: block.number, status: state.receiptStatus,
      logs: [{ address: settlement.address, blockHash: block.hash, transactionHash: hash, removed: false,
        topics: encodeEventTopics({ abi: fundingAbi, eventName: "Transfer", args: { from: alice, to: state.correctLog ? aliceAccount : bobAccount } }),
        data: encodeAbiParameters([{ type: "uint256" }], [BigInt(4_000_000)]) }] }),
  } as unknown as ReturnType<typeof createBaseRpc>;
  return { rpc, state, calls, usdcBalanceReads };
}

test("bindings persist by authenticated owner and never take an account from the caller", async () => {
  const store = createMemoryStore();
  const { rpc, state } = fixture();
  const accounts = createTradingAccounts(store);
  state.chain = 1;
  await assert.rejects(accounts.bind(alice, rpc), /Base is unavailable/);
  state.chain = 8453;
  const [first, concurrent] = await Promise.all([accounts.bind(alice, rpc), accounts.bind(alice, rpc)]);
  assert.deepEqual(first, concurrent);
  assert.equal(first.address, aliceAccount);
  assert.equal((await accounts.view(bob, undefined, rpc)).account, null);
  assert.equal((await createTradingAccounts(store).view(alice, "10000000", rpc)).account?.address, aliceAccount);
  assert.equal((await accounts.bind(bob, rpc)).address, bobAccount);
  const view = await accounts.view(alice, "10000000", rpc);
  assert.equal(view.snapshot?.allocatedRaw, "10000000");
  assert.equal(view.snapshot?.availableRaw, "4000000");
  assert.equal(view.snapshot?.primaryUsdcRaw, "20000000");
  assert.equal(view.snapshot?.balanceRaw, "14000000");
  assert.equal((await accounts.view(alice, "25000000", rpc)).snapshot?.allocatedRaw, "14000000");
});

test("unsigned setup and funding use the verified Base contracts and enforce balance and sole ownership", async () => {
  const { rpc, state, usdcBalanceReads } = fixture();
  const accounts = createTradingAccounts(createMemoryStore());
  await accounts.bind(alice, rpc);
  state.deployed = false;
  const setup = await accounts.prepare(alice, rpc, "setup", undefined);
  assert.equal(setup.to, accountFactory);
  assert.deepEqual(decodeFunctionData({ abi: factoryAbi, data: setup.data }).args, accountFactoryArgs(alice));
  await assert.rejects(accounts.prepare(alice, rpc, "fund", "1"), /on-chain account setup/);
  state.deployed = true;
  usdcBalanceReads.length = 0;
  const fund = await accounts.prepare(alice, rpc, "fund", "20");
  assert.deepEqual(usdcBalanceReads, [alice]);
  assert.equal(fund.chainId, 8453);
  assert.equal(fund.from, alice);
  assert.equal(fund.to, settlement.address);
  assert.deepEqual(decodeFunctionData({ abi: fundingAbi, data: fund.data }).args, [aliceAccount, BigInt(20_000_000)]);
  await assert.rejects(accounts.prepare(alice, rpc, "fund", "20.000001"), /exceeds/);
  await assert.rejects(accounts.prepare(alice, rpc, "fund", "-1"), /positive/);
  state.simulationPasses = false;
  await assert.rejects(accounts.prepare(alice, rpc, "fund", "1"), /did not pass simulation/);
  state.simulationPasses = true;
  state.count = BigInt(2);
  await assert.rejects(accounts.prepare(alice, rpc, "fund", "1"), /only owner/);
  state.correctImplementation = false;
  await assert.rejects(accounts.prepare(alice, rpc, "withdraw", "1"), /implementation could not/);
});

test("withdrawal and owner removal construct direct owner calls and recovery requires no Agentrail API", async () => {
  const { rpc, state, calls, usdcBalanceReads } = fixture();
  const accounts = createTradingAccounts(createMemoryStore());
  await accounts.bind(alice, rpc);
  const withdraw = await accounts.prepare(alice, rpc, "withdraw", "1.25");
  assert.deepEqual(usdcBalanceReads, [aliceAccount]);
  const execution = decodeFunctionData({ abi: accountAbi, data: withdraw.data });
  assert.equal(execution.functionName, "execute");
  assert.deepEqual(decodeFunctionData({ abi: fundingAbi, data: execution.args[2] }).args, [alice, BigInt(1_250_000)]);
  assert.equal(calls[0].account, alice);
  assert.equal(withdraw.to, aliceAccount);
  await assert.rejects(accounts.prepare(alice, rpc, "withdraw", "14.000001"), /exceeds/);
  await assert.rejects(accounts.prepare(alice, rpc, "revoke", "1"), /no additional owner/);
  state.count = BigInt(2);
  await assert.rejects(accounts.prepare(alice, rpc, "revoke", "0"), /Keep your primary/);
  const remove = await accounts.prepare(alice, rpc, "revoke", "1");
  assert.deepEqual(decodeFunctionData({ abi: accountAbi, data: remove.data }).args, [BigInt(1), accountOwnerBytes(bob)]);
  assert.equal(remove.to, aliceAccount);
  const exportText = accountRecovery({ owner: alice, address: aliceAccount });
  assert(exportText.includes(withdraw.to) && exportText.includes("cast calldata") && !exportText.includes("/api/"));
});

test("funding status only confirms the matching finalized USDC receipt for the registered owner", async () => {
  const { rpc, state } = fixture();
  const accounts = createTradingAccounts(createMemoryStore());
  await Promise.all([accounts.bind(alice, rpc), accounts.bind(bob, rpc)]);
  await assert.rejects(accounts.verifyFunding(bob, hash, rpc), /No matching direct USDC transfer/);
  state.finalized = false;
  assert.equal((await accounts.verifyFunding(alice, hash, rpc)).state, "pending");
  state.finalized = true;
  state.receiptBlock = numberToHex(9, { size: 32 });
  assert.equal((await accounts.verifyFunding(alice, hash, rpc)).state, "pending");
  state.receiptBlock = block.hash;
  state.correctLog = false;
  await assert.rejects(accounts.verifyFunding(alice, hash, rpc), /did not prove/);
  state.correctLog = true;
  assert.equal((await accounts.verifyFunding(alice, hash, rpc)).state, "confirmed");
  assert.equal((await accounts.view(alice, undefined, rpc)).funding?.amountRaw, "4000000");
});

test("NVDAc recovery fixes the token and recipient and rechecks the latest balance and ownership", async () => {
  const { rpc, state, calls } = fixture();
  const accounts = createTradingAccounts(createMemoryStore());
  await accounts.bind(alice, rpc);
  assert.equal((await accounts.view(alice, undefined, rpc, true)).nvdaBalanceRaw, "3249");
  state.count = BigInt(2);
  const request = await accounts.prepare(alice, rpc, "withdraw-nvdac", "3249");
  const execution = decodeFunctionData({ abi: accountAbi, data: request.data });
  assert.equal(execution.functionName, "execute");
  assert.equal(execution.args[0], deployedCopyPolicy.token.address);
  assert.deepEqual(decodeFunctionData({ abi: fundingAbi, data: execution.args[2] }).args, [alice, BigInt(3249)]);
  assert.equal(request.to, aliceAccount);
  assert.equal(calls[0].account, alice);
  await assert.rejects(accounts.prepare(alice, rpc, "withdraw-nvdac", { recipient: bob, amount: "1" }), /raw units/);
  state.nvda = BigInt(3248);
  await assert.rejects(accounts.prepare(alice, rpc, "withdraw-nvdac", "3249"), /latest NVDAc balance/);
  await assert.rejects(accounts.prepare(bob, rpc, "withdraw-nvdac", "1"), /record first/);
  state.owns = false;
  await assert.rejects(accounts.prepare(alice, rpc, "withdraw-nvdac", "1"), /could not be verified/);
});

async function withFinality<T>(level: string | undefined, run: () => Promise<T> | T) {
  const previous = process.env.AGENTRAIL_FINALITY_LEVEL;
  if (level === undefined) delete process.env.AGENTRAIL_FINALITY_LEVEL; else process.env.AGENTRAIL_FINALITY_LEVEL = level;
  try { return await run(); } finally {
    if (previous === undefined) delete process.env.AGENTRAIL_FINALITY_LEVEL; else process.env.AGENTRAIL_FINALITY_LEVEL = previous;
  }
}

test("funding confirms at the latest block in latest mode and a reverted receipt never confirms", async () => {
  await withFinality("latest", async () => {
    const { rpc, state } = fixture();
    const accounts = createTradingAccounts(createMemoryStore());
    await accounts.bind(alice, rpc);
    // The finalized head lags the receipt block; latest mode does not wait for it.
    state.finalized = false;
    assert.equal((await accounts.verifyFunding(alice, hash, rpc)).state, "confirmed");
  });
  await withFinality("latest", async () => {
    const { rpc, state } = fixture();
    const accounts = createTradingAccounts(createMemoryStore());
    await accounts.bind(alice, rpc);
    state.receiptStatus = "reverted";
    assert.equal((await accounts.verifyFunding(alice, hash, rpc)).state, "reverted");
  });
});
