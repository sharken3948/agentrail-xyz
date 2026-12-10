import assert from "node:assert/strict";
import test from "node:test";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, numberToHex, zeroAddress, type Address } from "viem";
import { deployedBytecode } from "@/contracts/B20CopyPolicy.artifact.json";
import { b20Assets } from "@/lib/b20/assets";
import { transferEvent } from "@/lib/b20/evidence";
import { aerodromeSlipstream, dromos, settlement, slipstream } from "@/lib/b20/venues";
import { copyReleaseAssets, copyReleaseMarket, deployedCopyPolicy } from "@/lib/b20/copy-release";
import { reviewQuote } from "@/lib/copy-trading/model";
import { createBaseRpc } from "@/lib/base/rpc";
import { createMemoryStore } from "@/lib/storage/atomic";
import { evaluateSignal, nextSignal, reviewNext, sizeCopy, type DeferredReview } from "@/lib/copy-trading/engine";
import { reconcileCopyReceipt, type SubmittedCopy } from "@/lib/copy-trading/receipts";
import { createStrategies } from "@/lib/copy-trading/strategies";
import { createCopyJournal } from "@/lib/copy-trading/order-journal";
import { forkPolicyAbi, processForkSignal, type CopyTransport } from "@/lib/copy-trading/fork-authorization";
import { CopyCheckError, describeCopyError, sourceSignalExpiresAt } from "@/lib/copy-trading/checks";
import { policySender, verifyPilotGrant, type readPilotExecutor } from "@/lib/copy-trading/pilot-executor";
import type { Monitor, SourceTrade } from "@/lib/copy-trading/monitor";
import { parseAllocation, type StrategyRecord } from "@/lib/copy-trading/model";
import { quoteLifetimeSeconds } from "@/lib/performance/copyability";
import type { CopyQuote } from "@/lib/performance/copy-plan";

const owner = "0x00000000000000000000000000000000000000aa";
const leader = "0x00000000000000000000000000000000000000bb";
const account = "0x00000000000000000000000000000000000000cc";
const pool = "0x00000000000000000000000000000000000000dd";
const asset = b20Assets[0].address;
const word = (value: number) => numberToHex(value, { size: 32 });
const router = slipstream[0].router;
const now = 6_000_000;
const buy: SourceTrade = { side: "BUY", token: asset, symbol: "NVDAc", block: 100, timestamp: 5999,
  hash: word(501), logIndex: 11, usdcRaw: "20000000", assetRaw: "1000", factory: slipstream[0].factory };
const sell: SourceTrade = { ...buy, side: "SELL", usdcRaw: "20000000", assetRaw: "1000" };
const record: StrategyRecord = { strategy: { trader: leader, revision: 2, status: "monitoring", updatedAt: now - 10_000,
  allocationRaw: "50000000", tradeLimitRaw: "10000000" }, activity: [] };
const monitor = (trades: SourceTrade[]): Monitor => ({ agentId: "6", from: 95, through: 101, blockHash: word(101),
  checkedAt: now, status: "checked", trades, positions: [] });

function fixture(trade: SourceTrade) {
  const selling = trade.side === "SELL";
  const input = selling ? asset : settlement.address;
  const opening = selling ? BigInt(4000) : BigInt(100_000_000);
  const debit = BigInt(selling ? trade.assetRaw : trade.usdcRaw);
  const options = { stale: false, wrongRouter: false, extraMovement: false, state: "owner-only",
    cash: BigInt(50_000_000), holding: BigInt(2000), priceImpact: 100, tokenLimit: selling ? BigInt(500) : BigInt(495) };
  return {
    options,
    context: {
      now: () => now,
      account: async () => ({ state: options.state, cash: options.cash, holding: options.holding }),
      rpc: {
        getChainId: async () => 8453,
        getBlock: async ({ blockNumber }: { blockNumber?: bigint }) => {
          const number = Number(blockNumber ?? BigInt(101));
          return { number: BigInt(number), hash: word(number), parentHash: word(number - 1), timestamp: BigInt(trade.timestamp) };
        },
        readContract: async ({ blockHash, requireCanonical }: { blockHash: string; requireCanonical: boolean }) => {
          assert(requireCanonical);
          return blockHash === word(99) ? opening : opening - debit;
        },
        getLogs: async ({ args }: { args: { from?: string } }) => args.from ? [
          { address: input, blockHash: word(100), transactionHash: options.extraMovement ? word(503) : trade.hash, logIndex: 10,
            args: { from: leader, to: pool, value: debit } },
        ] : [],
      } as unknown as ReturnType<typeof createBaseRpc>,
      quote: async (_token: Address, amount: bigint, sellSide: boolean): Promise<{ quote: CopyQuote }> => {
        assert.equal(sellSide, selling);
        const blockTimestamp = options.stale ? 5800 : 6000;
        return { quote: { side: trade.side, usdcRaw: String(amount), tokenRaw: String(selling ? 495 : 500),
          tokenLimitRaw: String(options.tokenLimit), tokenDecimals: 18, impactBps: options.priceImpact, slippageBps: 100,
          block: 102, blockHash: word(102), blockTimestamp, expiresAt: blockTimestamp + quoteLifetimeSeconds,
          inRangeLiquidityRaw: "100", simulation: "not-requested", tickSpacing: 100, pool,
          router: options.wrongRouter ? account : router, readiness: "Review only" } };
      },
    },
  };
}

test("settled BUY and SELL signals size proportionally using independent cash, holding and quote limits", async () => {
  assert.deepEqual(sizeCopy(buy, BigInt(100_000_000), BigInt(30_000_000), BigInt(0), BigInt(50_000_000), BigInt(10_000_000)),
    { amount: BigInt(6_000_000), tokenCap: null });
  const buyDecision = await evaluateSignal(record, buy, fixture(buy).context);
  assert.equal(buyDecision?.status, "eligible");
  assert.equal(buyDecision?.quote?.usdcRaw, "10000000");
  const sellDecision = await evaluateSignal(record, sell, fixture(sell).context);
  assert.equal(sellDecision?.status, "eligible");
  assert.equal(sellDecision?.quote?.usdcRaw, "9800000");
  assert.equal(Object.hasOwn(sellDecision?.quote ?? {}, "action"), false);
});

test("expired and unproven signals, liquidity, asset balance and revoked ownership fail closed", async () => {
  const { options, context } = fixture(sell);
  options.stale = true;
  assert.equal(await evaluateSignal(record, sell, context), null);
  options.stale = false;
  options.holding = BigInt(0);
  assert.match((await evaluateSignal(record, sell, context))!.reason, /holds none/);
  options.holding = BigInt(2000);
  options.state = "additional-owners";
  assert.match((await evaluateSignal(record, sell, context))!.reason, /ownership/);
  options.state = "owner-only";
  options.extraMovement = true;
  assert.match((await evaluateSignal(record, sell, context))!.reason, /opening balance/);
  options.extraMovement = false;
  options.tokenLimit = BigInt(501);
  assert.match((await evaluateSignal(record, sell, context))!.reason, /proportional token/);
  options.wrongRouter = true;
  assert.match((await evaluateSignal(record, sell, context))!.reason, /safety limits/);
  options.wrongRouter = false;
  options.priceImpact = 501;
  assert.match((await evaluateSignal(record, sell, context))!.reason, /safety limits/);
  assert.match((await evaluateSignal(record, { ...sell, timestamp: 3000 }, context))!.reason, /expired/);
  const dry = fixture(buy);
  dry.options.cash = BigInt(0);
  assert.match((await evaluateSignal(record, buy, dry.context))!.reason, /insufficient USDC/);
});

test("release review only accepts passed tokens and independently verified Aerodrome sources", async () => {
  assert.deepEqual(copyReleaseAssets.map(token => token.symbol),
    ["NVDAc", "SNDKc", "ANTc", "GOOGLc", "AMZNc", "MSTRc", "METAc", "SPCXc", "AAPLc", "MUc"]);
  assert.equal(copyReleaseAssets.filter(token => token.marketStatus === "PASS").length, 7);
  assert.deepEqual(copyReleaseAssets.filter(token => token.inDeployedPolicy).map(token => token.address), [deployedCopyPolicy.token.address]);
  assert.equal(deployedCopyPolicy.token.symbol, "NVDAc");
  assert.equal(copyReleaseMarket.automaticExecution, false);
  const { context } = fixture(buy);
  for (const factory of [undefined, dromos.factory]) {
    assert.match((await evaluateSignal(record, { ...buy, factory }, context))!.reason, /no verified Aerodrome/);
  }
  for (const token of copyReleaseAssets.filter(token => token.marketStatus !== "PASS")) {
    assert.equal((await evaluateSignal(record, { ...buy, token: token.address, symbol: token.symbol }, context))!.reason, token.reason);
  }
  assert.match((await evaluateSignal(record, { ...buy, token: b20Assets.find(item => item.symbol === "MSFTc")!.address }, context))!.reason, /unsupported/);
});

test("Preview quote is suppressed as soon as the source expires, even if the quote remains fresh", async () => {
  const { context } = fixture(buy);
  const decision = (await evaluateSignal(record, buy, context))!;
  const sourceExpiry = buy.timestamp * 1000 + 30 * 60_000;
  const freshQuote = { ...decision, quote: { ...decision.quote!, expiresAt: sourceExpiry / 1000 + 10 } };
  assert.equal(reviewQuote(freshQuote, buy.timestamp, sourceExpiry - 1).quote, freshQuote.quote);
  assert.deepEqual(reviewQuote(freshQuote, buy.timestamp, sourceExpiry), { quote: null, reason: "Source signal expired." });
  assert.equal(reviewQuote(freshQuote, undefined, sourceExpiry - 1).quote, null);
  assert.equal(reviewQuote(decision, buy.timestamp, decision.quote!.expiresAt * 1000).quote, null);
});

test("journal is wallet scoped, chronological, duplicate-safe, and rejects results racing pause or stop", async () => {
  let time = now - 10_000;
  const strategies = createStrategies(createMemoryStore(() => time));
  const { trader, allocationRaw, tradeLimitRaw } = record.strategy;
  await strategies.change(owner, { revision: 0, settings: { trader, allocationRaw, tradeLimitRaw } });
  const active = (await strategies.change(owner, { revision: 1, action: "monitor" }))!;
  time = now;
  const newer = { ...buy, hash: word(555), logIndex: 15 };
  const source = monitor([newer, buy, buy]);
  assert.equal(nextSignal(active, source)?.hash, buy.hash);
  assert.equal(nextSignal(active, { ...source, status: "gap" }), null);
  const results = await Promise.all([1, 2].map(() => reviewNext(strategies, owner, active, source, fixture(buy).context)));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(await strategies.read(leader), null);
  const after = (await strategies.read(owner))!;
  assert.equal(nextSignal(after, source)?.hash, newer.hash);
  const previous = after.decisions![0];
  const quote = previous.quote!;
  const refreshed = { ...previous, checkedAt: quote.expiresAt * 1000,
    quote: { ...quote, expiresAt: quote.expiresAt + quoteLifetimeSeconds } };
  assert.equal(await strategies.recordDecision(owner, refreshed, previous), null);
  time = refreshed.checkedAt;
  assert.deepEqual(await strategies.recordDecision(owner, refreshed, previous), refreshed);
  assert.equal(await strategies.recordDecision(owner, refreshed, previous), null);
  assert.equal((await strategies.read(owner))?.decisions?.length, 1);
  const pending = (await evaluateSignal(after, newer, fixture(newer).context))!;
  await strategies.change(owner, { revision: 2, action: "pause" });
  assert.equal(await strategies.recordDecision(owner, pending), null);
  await strategies.change(owner, { revision: 3, action: "stop" });
  assert.equal(await strategies.recordDecision(owner, pending), null);
  assert.equal((await strategies.read(owner))?.decisions?.length, 1);
});

test("only exact canonical finalized settlement can confirm a known BUY or SELL submission", async () => {
  for (const side of ["BUY", "SELL"] as const) {
    const selling = side === "SELL";
    const order: SubmittedCopy = { side, sender: owner, target: account, account, pool, token: asset, hash: word(50),
      calldata: "0x1234", maximumIn: BigInt(1000), minimumOut: BigInt(20) };
    let status = "success";
    let final = 101;
    let tamper = false;
    let wrongUsdc = false;
    const log = (address: Address, from: Address, to: Address, value: bigint, logIndex: number) => ({ address, logIndex,
      transactionHash: order.hash, blockHash: word(100), topics: encodeEventTopics({ abi: [transferEvent], eventName: "Transfer", args: { from, to } }),
      data: encodeAbiParameters([{ type: "uint256" }], [value]) });
    const client = {
      getChainId: async () => 8453,
      getBlock: async ({ blockNumber }: { blockNumber?: bigint }) => ({ number: blockNumber ?? BigInt(final), hash: word(Number(blockNumber ?? final)) }),
      getTransaction: async () => ({ to: account, from: owner, input: order.calldata, hash: order.hash, blockHash: word(100), blockNumber: BigInt(100), value: BigInt(0) }),
      getTransactionReceipt: async () => ({ to: account, from: owner, status, blockNumber: BigInt(100), blockHash: word(100), transactionHash: order.hash,
        logs: [log(selling ? asset : settlement.address, account, tamper ? leader : pool, BigInt(selling || wrongUsdc ? 999 : 1000), 3),
          log(selling ? settlement.address : asset, pool, account, BigInt(selling && !wrongUsdc ? 20 : 21), 4)] }),
    } as unknown as ReturnType<typeof createBaseRpc>;
    assert.equal((await reconcileCopyReceipt(client, order)).status, "confirmed");
    wrongUsdc = true;
    assert.equal((await reconcileCopyReceipt(client, order)).status, "unverified");
    wrongUsdc = false;
    tamper = true;
    assert.equal((await reconcileCopyReceipt(client, order)).status, "unverified");
    tamper = false;
    status = "reverted";
    assert.equal((await reconcileCopyReceipt(client, order)).status, "failed");
    final = 99;
    assert.equal((await reconcileCopyReceipt(client, order)).status, "pending");

    const store = createMemoryStore();
    const journal = createCopyJournal(store);
    const { hash, maximumIn, minimumOut, ...plan } = order;
    const intent = { ...plan, maximumIn: String(maximumIn), minimumOut: String(minimumOut), preparedAtBlock: "99" };
    const id = "8453:" + buy.hash + ":" + buy.logIndex;
    const claims = await Promise.all([journal.claim(owner, id, intent), journal.claim(owner, id, intent)]);
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal(await journal.read(leader, id), null);
    assert.equal(await journal.releaseUnsent(owner, id, { ...intent, preparedAtBlock: "98" }), false);
    assert.equal(await journal.releaseUnsent(owner, id, intent), true);
    assert.equal(await journal.claim(owner, id, intent), true);
    assert.equal(await journal.saveHash(owner, id, hash), true);
    assert.equal(await journal.releaseUnsent(owner, id, intent), false);
    assert.equal(await journal.saveHash(owner, id, word(51)), false);
    const reopened = createCopyJournal(store);
    assert.equal((await reopened.reconcile(owner, id, client))?.status, "submitted");
    final = 101;
    status = "success";
    tamper = true;
    assert.equal((await reopened.reconcile(owner, id, client))?.status, "unverified");
    assert.equal((await reopened.statuses(owner, [id]))[0].settlement, null);
    tamper = false;
    if (selling) status = "reverted";
    const result = await reopened.reconcile(owner, id, client);
    assert.equal(result?.status, selling ? "failed" : "confirmed");
    const [published] = await reopened.statuses(owner, [id, id]);
    assert.deepEqual(published.settlement, selling ? null : { inputRaw: "1000", outputRaw: "21", blockHash: word(100) });
  }
});

test("a stopped strategy recovers an earlier unresolved order without sending", async () => {
  let time = now - 10_000;
  const store = createMemoryStore(() => time);
  const strategies = createStrategies(store);
  const journal = createCopyJournal(store);
  const { trader, allocationRaw, tradeLimitRaw } = record.strategy;
  await strategies.change(owner, { revision: 0, settings: { trader, allocationRaw, tradeLimitRaw } });
  const active = (await strategies.change(owner, { revision: 1, action: "monitor" }))!;
  time = now;
  const later = { ...buy, logIndex: buy.logIndex + 1 };
  const source = monitor([buy, later]);
  const { context } = fixture(buy);
  const first = (await reviewNext(strategies, owner, active, source, context))!;
  const policy = leader;
  const calldata = "0x1234";
  await journal.claim(owner, first.id, { sender: owner, target: policy, calldata, account, pool, token: asset,
    side: "BUY", maximumIn: "1000", minimumOut: "20", preparedAtBlock: "100" });
  const second = await reviewNext(strategies, owner, (await strategies.read(owner))!, source, fixture(later).context);
  assert.equal(second?.logIndex, later.logIndex);
  await strategies.change(owner, { revision: 2, action: "stop" });
  const hash = word(123);
  const rpc = {
    getChainId: async () => 8453,
    getBlock: async ({ blockTag }: { blockTag?: string } = {}) => ({ number: BigInt(blockTag === "finalized" ? 99 : 101) }),
    getLogs: async () => [{ transactionHash: hash }],
    getTransaction: async () => ({ to: policy, from: owner, input: calldata, value: BigInt(0), hash }),
    getTransactionReceipt: async () => ({ blockNumber: BigInt(100) }),
  } as unknown as ReturnType<typeof createBaseRpc>;
  const result = await processForkSignal({ rpc, send: async () => assert.fail("stopped strategy sent a transaction") },
    { account: { owner, address: account }, executor: owner, policy, strategies, journal }, source, context);
  assert.equal(result?.decision.id, first.id);
  assert.equal(result?.order?.status, "submitted");
  assert.deepEqual(await journal.statuses(owner, [first.id]), [{ id: first.id, status: "submitted", hash, settlement: null }]);
});

test("a fresh NVDAc pilot starts after Agent 1233431's finalized bootstrap BUY", async () => {
  const trader = "0x76c845aa82a99ec2d7799645b13963ddfcd43940";
  const bootstrap: SourceTrade = {
    ...buy, block: 65_537_073, timestamp: 1_796_297_790, logIndex: 133,
    hash: "0x65bdd7bf25f22d9df88c9b90df4c9c74a93bba9c5dad28794291ec1f1bd15fc3",
    usdcRaw: "10000", assetRaw: "6775", factory: aerodromeSlipstream[2].factory,
  };
  let time = (bootstrap.timestamp + 10) * 1000;
  const store = createMemoryStore(() => time);
  const strategies = createStrategies(store);
  const journal = createCopyJournal(store);
  const limits = parseAllocation("0.09", "0.01");
  assert.deepEqual(limits, { allocationRaw: "90000", tradeLimitRaw: "10000" });
  const draft = await strategies.change(owner, { revision: 0, settings: { trader, ...limits! } });
  assert.equal(draft?.strategy.status, "draft");
  time += 1000;
  const active = (await strategies.change(owner, { revision: 1, action: "monitor" }))!;
  const source: Monitor = { ...monitor([bootstrap]), agentId: "1233431", through: bootstrap.block + 100, checkedAt: time };
  assert.equal(nextSignal(active, source), null);
  const { context } = fixture(bootstrap);
  const step = await processForkSignal({ rpc: context.rpc, send: async () => assert.fail("bootstrap was submitted") },
    { account: { owner, address: account }, executor: owner, policy: leader, strategies, journal }, source, context);
  assert.equal(step, null);
  const fresh = { ...bootstrap, hash: word(507), timestamp: time / 1000 + 1, block: bootstrap.block + 101 };
  assert.equal(nextSignal(active, { ...source, through: fresh.block, trades: [fresh, bootstrap] })?.hash, fresh.hash);
});

test("the finalized December 4 NVDAc SELL remains eligible for review after a lagging RPC read", async () => {
  const trader = "0x76c845aa82a99ec2d7799645b13963ddfcd43940";
  const pilotPool = "0x853F5f1B92b16714Fe6CDA67CAad0856B83C7ab9";
  const { factory, router } = aerodromeSlipstream[2];
  const trade: SourceTrade = {
    hash: "0xdd9447b6dcb5f1a65852475fd5913e5a6e958fc345c540522cc133d141684039",
    block: 65_915_681, timestamp: 1_796_373_511, logIndex: 339,
    side: "SELL", symbol: "NVDAc", token: "0xb20000000000000000000078ee7ce2fe4908108c",
    factory, assetRaw: "6271", usdcRaw: "9000",
  };
  const id = "8453:" + trade.hash + ":339";
  const blockHash = "0x2705fb5fbf74d3a0c621d0541c3068c51b9b171901fab209c47951b4970647e4";
  const parentHash = "0xbb4a0ea64aab8d71d8e3b336ec885ad21f2e4db84ab269d61d5956b6ecb8d5bc";
  const checkedAt = 1_796_374_745_249;
  const strategy: StrategyRecord = { activity: [], strategy: { trader, status: "monitoring", revision: 8,
    updatedAt: 1_796_373_494_501, allocationRaw: "5000", tradeLimitRaw: "5000" } };
  const source: Monitor = { agentId: "1233431", from: 65_527_939, through: 65_916_554, checkedAt,
    blockHash: "0x557fe0a4043b90f48ea43df65c9a5f3514500fcd3948211d610524a7171bf92c",
    status: "checked", trades: [trade], positions: null };
  const store = createMemoryStore(() => checkedAt);
  const strategies = createStrategies(store);
  await store.swap("copy-strategy:" + owner, null, JSON.stringify(strategy));
  const deferred: DeferredReview[] = [];
  let finalized = 65_914_060;
  const context = {
    now: () => checkedAt,
    onDeferred: (review: DeferredReview) => deferred.push(review),
    account: async () => ({ state: "owner-only", cash: BigInt(0), holding: BigInt(6669) }),
    rpc: {
      getChainId: async () => 8453,
      getBlock: async ({ blockNumber, blockTag }: { blockNumber?: bigint; blockTag?: string }) => {
        if (blockTag === "finalized") return { number: BigInt(finalized) };
        return { number: blockNumber, hash: blockNumber === BigInt(trade.block) ? blockHash : parentHash, parentHash,
          timestamp: BigInt(trade.timestamp) };
      },
      readContract: async ({ blockHash: at, requireCanonical }: { blockHash: string; requireCanonical: boolean }) => {
        assert.equal(requireCanonical, true);
        assert([blockHash, parentHash].includes(at));
        return BigInt(at === parentHash ? 13460 : 7189);
      },
      getLogs: async ({ args }: { args: { from?: string } }) => args.from ? [{
        address: trade.token, blockHash, transactionHash: trade.hash, logIndex: 338,
        args: { from: trader, to: pilotPool, value: BigInt(6271) },
      }] : [],
    } as unknown as ReturnType<typeof createBaseRpc>,
    quote: async (token: Address, amount: bigint, sellSide: boolean): Promise<{ quote: CopyQuote }> => {
      assert.equal(token.toLowerCase(), trade.token);
      assert.equal(sellSide, true);
      assert.equal(amount, BigInt(4369));
      return { quote: { side: "SELL", usdcRaw: "4369", tokenRaw: "3053", tokenLimitRaw: "3083",
        tokenDecimals: 8, impactBps: 1, slippageBps: 100, inRangeLiquidityRaw: "8902752830", simulation: "not-requested",
        block: 65_921_850, blockTimestamp: 1_796_374_745, expiresAt: 1_796_374_805,
        blockHash: "0x5dd4450f5a8f6765bb70f58572adbfa1051ca7864d32d1298fd290d3feb60213",
        tickSpacing: 10, pool: pilotPool, router, readiness: "Review only" } };
    },
  };

  assert.equal(nextSignal(strategy, source)?.hash, trade.hash);
  assert.equal(await reviewNext(strategies, owner, strategy, source, context), null);
  assert.deepEqual(deferred, [{ id, revision: 8, reason: "awaiting-finality" }]);
  assert.deepEqual(await strategies.read(owner), strategy);
  assert.equal((await evaluateSignal(strategy, trade, {
    ...context, now: () => sourceSignalExpiresAt(trade.timestamp),
  }))?.reason, "Source signal expired.");

  finalized = source.through;
  const quoteFailed = { ...context, quote: async () => { throw new Error("omitted RPC details"); } };
  assert.equal(await reviewNext(strategies, owner, strategy, source, quoteFailed), null);
  assert.deepEqual(deferred.at(-1), { id, revision: 8, reason: "quote-read-failed" });
  assert.deepEqual(await strategies.read(owner), strategy);

  const noQuote = { ...context, quote: async () => assert.fail("blocked signal requested a quote") };
  assert.equal((await evaluateSignal(strategy, trade, {
    ...noQuote, now: () => (trade.timestamp + 1801) * 1000,
  }))?.reason, "Source signal expired.");
  assert.equal((await evaluateSignal(strategy, trade, {
    ...noQuote, account: async () => ({ ...await context.account(), state: "additional-owners" }),
  }))?.reason, "Trading account setup or sole ownership is unverified.");

  const decision = await reviewNext(strategies, owner, strategy, source, context);
  assert.equal(decision?.status, "eligible");
  assert.equal(decision?.quote?.usdcRaw, "4369");
  const reviewed = (await strategies.read(owner))!;
  assert.equal(nextSignal(reviewed, source), null);
  assert.equal(await reviewNext(strategies, owner, reviewed, source, noQuote), null);
  assert.equal((await strategies.read(owner))?.decisions?.length, 1);
});

for (const trade of [buy, sell]) {
  test(`${trade.side} cached eligibility and retries stop at the original source expiry`, async () => {
    const expiry = sourceSignalExpiresAt(trade.timestamp);
    const expirySecond = BigInt(expiry / 1000);
    let time = expiry - 1;
    let blockTime = expirySecond - BigInt(1);
    let used = false;
    let grantExecutor: Address = owner;
    let preparations = 0, broadcasts = 0;
    const context = fixture(trade).context;
    const original = (await evaluateSignal(record, trade, context))!;
    const cached = { ...original, quote: { ...original.quote!, usdcRaw: "4369", router: aerodromeSlipstream[2].router,
      expiresAt: Number(expirySecond) + 45 } };
    const store = createMemoryStore(() => time);
    const strategies = createStrategies(store);
    const journal = createCopyJournal(store);
    const strategyKey = "copy-strategy:" + owner;
    const seed = async (decision = cached) => {
      assert(await store.swap(strategyKey, (await store.read(strategyKey)).value,
        JSON.stringify({ ...record, decisions: [decision] })));
    };
    const rpc = {
      getBlock: async ({ blockNumber }: { blockNumber?: bigint } = {}) => ({
        number: blockNumber ?? BigInt(cached.quote.block), hash: cached.quote.blockHash, timestamp: blockTime,
      }),
      readContract: async ({ functionName }: { functionName: string }) => {
        switch (functionName) {
          case "market": return [cached.quote.pool];
          case "grants": return [grantExecutor, expirySecond + BigInt(120), BigInt(5000), BigInt(5000), BigInt(0), BigInt(1)];
          case "getAddress": return account;
          case "isOwnerAddress": return true;
          case "used": return used;
          default: assert.fail("unhandled contract read");
        }
      },
    } as unknown as ReturnType<typeof createBaseRpc>;
    const inputs = { account: { owner, address: account }, executor: owner, policy: leader, strategies, journal } as const;
    let crossAt: "signing" | "broadcast" | null = null;
    const prepare: NonNullable<CopyTransport["prepare"]> = async (_from, _target, data, assertFresh) => {
      preparations++;
      const decoded = decodeFunctionData({ abi: forkPolicyAbi, data });
      assert.equal(decoded.functionName, "trade");
      if (decoded.functionName !== "trade") assert.fail("unexpected order");
      assert.equal(decoded.args[1].deadline, expirySecond - BigInt(1));
      assert.equal(decoded.args[1].sell, trade.side === "SELL");
      if (crossAt === "signing") time = expiry;
      assertFresh();
      return { hash: word(99), broadcast: async () => {
        if (crossAt === "broadcast") time = expiry;
        assertFresh();
        broadcasts++;
        return word(99);
      } };
    };
    const run = () => processForkSignal({ rpc, prepare }, inputs, monitor([trade]), {
      ...context, now: () => time, quote: async () => assert.fail("the cached signal requested a quote"),
    });

    await seed();
    used = true;
    await assert.rejects(run, { check: "signal-consumed" });
    used = false;
    grantExecutor = zeroAddress;
    await assert.rejects(run, { check: "grant-missing" });
    grantExecutor = leader;
    await assert.rejects(run, { check: "grant-executor" });
    grantExecutor = owner;
    assert.equal(preparations, 0);
    // Beta instant mode (AGENTRAIL_FINALITY_LEVEL=latest): an unverifiable source receipt stops before any preparation or send.
    process.env.AGENTRAIL_FINALITY_LEVEL = "latest";
    try { await assert.rejects(run, { check: "source-unconfirmed" }); } finally { delete process.env.AGENTRAIL_FINALITY_LEVEL; }
    assert.equal(preparations, 0);
    assert.equal(await journal.read(owner, cached.id), null);

    for (const checkpoint of ["signing", "broadcast"] as const) {
      await seed();
      time = expiry - 1;
      crossAt = checkpoint;
      assert.equal((await run())?.decision.reason, "Source signal expired.");
      assert.equal(await journal.read(owner, cached.id), null);
      assert.equal(await run(), null);
    }
    assert.equal(preparations, 2);
    assert.equal(broadcasts, 0);

    await seed();
    assert.equal(time, expiry);
    assert.equal((await run())?.decision.reason, "Source signal expired.");
    time--;
    assert.equal(await run(), null, "A persisted source expiry is terminal even if the local clock moves backwards");
    assert.equal(preparations, 2);

    await seed();
    blockTime = expirySecond;
    assert.equal((await run())?.decision.reason, "Source signal expired.");
    assert.equal(preparations, 2);

    await seed();
    blockTime = expirySecond - BigInt(1);
    time = expiry - 1;
    crossAt = null;
    let authorized = 0;
    await assert.rejects(() => processForkSignal({ rpc, prepare }, { ...inputs, guard: async () => {
      if (++authorized === 2) throw new CopyCheckError("strategy-changed");
    } }, monitor([trade]), { ...context, now: () => time }), { check: "strategy-changed" });
    assert.equal(preparations, 3);
    assert.equal(broadcasts, 0);
    assert.equal(await journal.read(owner, cached.id), null);

    // Unsent orders returned their prepaid slots (5000/5000 allows 2 orders); a full counter refuses before claiming.
    for (const id of ["8453:x:1", "8453:y:1"]) assert(await journal.reserveGrantOrder(owner, account, BigInt(1), id, 2));
    await seed();
    await assert.rejects(run, { check: "grant-orders-exhausted" });
    assert.equal(await journal.read(owner, cached.id), null);
    assert.equal(broadcasts, 0);
  });
}

test("grant diagnostics are specific and omit opaque errors", () => {
  const timestamp = BigInt(100);
  const grant = [owner, timestamp + BigInt(1), BigInt(4369), BigInt(4369), BigInt(0), BigInt(1)] as const;
  assert.doesNotThrow(() => verifyPilotGrant(grant, owner, timestamp));
  assert.throws(() => verifyPilotGrant(grant, leader, timestamp), { check: "grant-executor" });
  assert.throws(() => verifyPilotGrant(grant, owner, timestamp + BigInt(1)), { check: "grant-expired" });
  const [, expires, perOrder, total, spent, version] = grant;
  assert.throws(() => verifyPilotGrant([zeroAddress, expires, perOrder, total, spent, version], owner, timestamp), { check: "grant-missing" });
  assert.deepEqual(describeCopyError(new CopyCheckError("grant-missing")),
    { check: "grant-missing", reason: "The Smart Wallet has no active policy grant." });
  assert.deepEqual(describeCopyError(new Error("opaque RPC details")), { check: "unexpected-error" });
});

test("the signer accepts grants up to the 7-day policy bound and rejects longer ones", () => {
  const timestamp = BigInt(100), week = BigInt(7 * 24 * 3600);
  const grant = (expiry: bigint) => [owner, expiry, BigInt(4369), BigInt(4369), BigInt(0), BigInt(1)] as const;
  assert.doesNotThrow(() => verifyPilotGrant(grant(timestamp + week), owner, timestamp));
  assert.throws(() => verifyPilotGrant(grant(timestamp + week + BigInt(1)), owner, timestamp), { check: "grant-limits" });
});

test("the order counter caps executor orders per grant version and keeps retried signals", async () => {
  const journal = createCopyJournal(createMemoryStore());
  const version = BigInt(3);
  assert(await journal.reserveGrantOrder(owner, account, version, "8453:a:1", 2));
  assert(await journal.reserveGrantOrder(owner, account, version, "8453:a:1", 2));
  assert(await journal.reserveGrantOrder(owner, account, version, "8453:b:1", 2));
  assert.equal(await journal.reserveGrantOrder(owner, account, version, "8453:c:1", 2), false);
  // A new grant version starts a new prepaid allowance.
  assert(await journal.reserveGrantOrder(owner, account, version + BigInt(1), "8453:c:1", 2));
  // An order that never reached broadcast gives its slot back.
  await journal.releaseGrantOrder(owner, account, version, "8453:b:1");
  assert(await journal.reserveGrantOrder(owner, account, version, "8453:c:1", 2));
  assert.deepEqual(describeCopyError(new CopyCheckError("grant-orders-exhausted")),
    { check: "grant-orders-exhausted", reason: "The prepaid execution orders for this grant are used up. Grant again to continue." });
});

test("the configured policy sender checks freshness after RPC preparation and before signing", async t => {
  const expiry = sourceSignalExpiresAt(sell.timestamp);
  let time = expiry - 1;
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { id, method, params } = JSON.parse(init.body as string);
    calls.push(method);
    switch (method) {
      case "eth_chainId": return Response.json({ id, jsonrpc: "2.0", result: "0x2105" });
      case "eth_getCode": return Response.json({ id, jsonrpc: "2.0", result: deployedBytecode });
      case "eth_fillTransaction":
        time = expiry;
        return Response.json({ id, jsonrpc: "2.0", result: { tx: {
          ...params[0], gas: "0x5208", nonce: "0x0", chainId: "0x2105", type: "0x2",
          maxFeePerGas: "0x200000", maxPriorityFeePerGas: "0x100000",
        } } });
      default: assert.fail("unexpected RPC method: " + method);
    }
  });
  const signer = { type: "local", address: owner,
    signTransaction: async () => assert.fail("expired source reached signing") } as unknown as ReturnType<typeof readPilotExecutor>;
  const prepare = policySender(signer, leader, account);
  const data = encodeFunctionData({ abi: forkPolicyAbi, functionName: "trade", args: [account, {
    token: asset, sell: true, usdc: BigInt(4369), tokenLimit: BigInt(500),
    deadline: BigInt(expiry / 1000 - 1), sourceHash: sell.hash as `0x${string}`, sourceLogIndex: sell.logIndex,
    grantVersion: BigInt(1),
  }] });
  await assert.rejects(prepare(owner, leader, data, () => {
    if (time >= expiry) throw new CopyCheckError("source-expired");
  }), { check: "source-expired" });
  assert(calls.includes("eth_fillTransaction"));
});
