import "server-only";

import { encodeAbiParameters, encodeFunctionData, isHash, keccak256, parseAbi, zeroAddress, type Address, type Hash, type Hex } from "viem";
import { aerodromeSlipstream } from "@/lib/b20/venues";
import { copyReleaseAsset } from "@/lib/b20/copy-release";
import { createBaseRpc } from "@/lib/base/rpc";
import { parseBaseAddress } from "@/lib/wallets/model";
import { accountAbi, accountFactory, accountFactoryArgs, factoryAbi, grantOrderLimit, policyWalletCall, pilotDuration, pilotPerOrder, pilotTurnover, type TradingAccount } from "./account-model";
import { withBuilderSuffix } from "./builder-code";
import type { CopyDecision } from "./model";
import { evaluateSignal, reviewNext } from "./engine";
import type { Monitor, SourceTrade } from "./monitor";
import { createCopyJournal, type CopyOrder } from "./order-journal";
import type { createStrategies } from "./strategies";
import { CopyCheckError, sourceSignalExpiresAt, sourceSignalTimeCheck } from "./checks";
import { finalityLevel, sourceTradeStillConfirmed } from "./finality";

export const baseForkUrl = "http://127.0.0.1:4398";
export const baseForkBlock = BigInt(65_058_788);
export const baseForkHash = "0x303f76d8f420d23bcf856674f1b8020d190d2e21d9a98646ccdebf0528ff8b15";
export { pilotPerOrder, pilotTurnover, pilotDuration } from "./account-model";
type Rpc = ReturnType<typeof createBaseRpc>;
type SendCopy = (from: Address, to: Address, data: Hex) => Promise<Hash>;
type PrepareCopy = (from: Address, to: Address, data: Hex, assertFresh: () => void) =>
  Promise<{ hash: Hash; broadcast(): Promise<Hash> }>;
export type CopyTransport = { rpc: Rpc; logRpc?: Rpc } &
  ({ send: SendCopy; prepare?: never } | { prepare: PrepareCopy; send?: never });
export const forkPolicyAbi = parseAbi([
  "function authorize(address executor,uint64 perOrderUSDC,uint64 totalUSDC,uint64 expiry)",
  "function revoke()",
  "function grants(address wallet) view returns(address executor,uint64 expiry,uint64 perOrderUSDC,uint64 totalUSDC,uint64 usedUSDC,uint64 version)",
  "function used(address wallet,bytes32 signal) view returns(bool)",
  "function market(address token) pure returns(address pool,address feed)",
  "function trade(address wallet,(address token,bool sell,uint64 usdc,uint256 tokenLimit,uint64 deadline,bytes32 sourceHash,uint32 sourceLogIndex,uint64 grantVersion) order)",
  "event Settled(address indexed wallet,bytes32 indexed signal,address indexed token,bool sell,uint256 usdc,uint256 tokenAmount)",
]);
const zero = BigInt(0);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function forkAuthorizationRequest(account: TradingAccount, policy: Address,
  grant?: { executor: Address; perOrder: bigint; total: bigint; expiry: bigint }) {
  const data = policyWalletCall(account, policy, grant);
  return { from: account.owner, to: account.address, chainId: 8453, value: "0x0", data } as const;
}

export async function createCopyFork() {
  if (process.env.VERCEL_ENV || process.env.NODE_ENV === "production") throw new Error("The copy policy is local fork only.");
  const rpc = createBaseRpc(undefined, baseForkUrl);
  const [node, chain, anchor] = await Promise.all([
    rpc.request({ method: "web3_clientVersion" }),
    rpc.getChainId(),
    rpc.getBlock({ blockNumber: baseForkBlock }),
  ]);
  if (!node.startsWith("anvil/") || chain !== 8453 || anchor.hash !== baseForkHash) {
    throw new Error("The local B20 Base fork is unavailable or has a different audit block.");
  }
  return { rpc, send: sendUnsigned };
}

async function sendUnsigned(from: Address, to: Address | null, data: Hex): Promise<Hash> {
  // The only submission method is an Anvil extension. There is no signing, configurable URL or live transport.
  const response = await fetch(baseForkUrl, { method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(25_000),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendUnsignedTransaction",
      params: [{ from, ...(to && { to }), data, value: "0x0", gas: "0x3d0900" }] }),
  });
  const result = await response.json() as { result?: Hash; error?: { message?: string } };
  if (!response.ok || !result.result || !isHash(result.result)) throw new Error(result.error?.message ?? "Unsigned fork transaction rejected.");
  return result.result;
}

async function recoverCopyOrder(transport: CopyTransport,
  journal: ReturnType<typeof createCopyJournal>, owner: Address, id: string, previous: CopyOrder) {
  const { rpc } = transport;
  if (previous.status === "awaiting-submission") {
    // An interrupted send may have mined. Confirm the unique wallet/signal log and exact
    // transaction. An order with an unknown submission outcome is never sent again.
    const [, hash, logIndex] = id.split(":");
    if (!isHash(hash) || !/^\d{1,10}$/.test(logIndex ?? "") || Number(logIndex) > 0xffffffff) return previous;
    const { preparedAtBlock, target, account, sender, calldata } = previous.intent;
    const signal = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint32" }], [hash, Number(logIndex)]));
    const block = await rpc.getBlock({ blockTag: "latest" });
    const fromBlock = BigInt(preparedAtBlock);
    const toBlock = block.number < fromBlock + BigInt(499) ? block.number : fromBlock + BigInt(499);
    if (toBlock < fromBlock) return previous;
    const logs = await (transport.logRpc ?? rpc).getLogs({ address: target, event: forkPolicyAbi[6], args: { wallet: account, signal },
      fromBlock, toBlock, strict: true });
    if (logs.length === 1 && !logs[0].removed && logs[0].transactionHash) {
      const tx = await rpc.getTransaction({ hash: logs[0].transactionHash });
      if (tx.to && same(tx.to, target) && same(tx.from, sender) && same(tx.input, calldata) && tx.value === zero) {
        await journal.saveHash(owner, id, tx.hash);
      }
    }
  }
  return journal.reconcile(owner, id, rpc);
}

export async function executeForkCopy(fork: CopyTransport,
  { account, executor, policy, strategies, journal, decision, trade, now = Date.now, guard }: {
    account: TradingAccount; executor: Address; policy: Address; strategies: ReturnType<typeof createStrategies>;
    journal: ReturnType<typeof createCopyJournal>; decision: CopyDecision; trade: SourceTrade; now?: () => number; guard?: (revision: number, grantVersion: bigint) => Promise<void>;
  }) {
  const latest = await strategies.read(account.owner);
  if (latest?.strategy.status !== "monitoring" || latest.strategy.revision !== decision.revision) {
    throw new CopyCheckError("strategy-changed");
  }
  const reviewed = latest.decisions?.find(item => item.id === decision.id && item.revision === latest.strategy.revision);
  const token = parseBaseAddress(trade.token);
  const asset = token && copyReleaseAsset(token);
  const quote = reviewed?.quote;
  if (reviewed?.status !== "eligible" || !token || asset?.marketStatus !== "PASS" ||
      !quote || quote.router.toLowerCase() !== aerodromeSlipstream[2].router.toLowerCase() || quote.side !== trade.side ||
      reviewed.side !== trade.side || reviewed.symbol !== asset.symbol || reviewed.trader !== latest.strategy.trader ||
      reviewed.block !== trade.block || !isHash(trade.hash) || !Number.isSafeInteger(trade.logIndex) ||
      trade.logIndex < 0 || trade.logIndex > 0xffffffff ||
      reviewed.id !== "8453:" + trade.hash + ":" + trade.logIndex) throw new CopyCheckError("signal-invalid");

  const [market, block, grant, mapped, ownerStillAuthorized] = await Promise.all([
    fork.rpc.readContract({ address: policy, abi: forkPolicyAbi, functionName: "market", args: [token] }),
    fork.rpc.getBlock(),
    fork.rpc.readContract({ address: policy, abi: forkPolicyAbi, functionName: "grants", args: [account.address] }),
    fork.rpc.readContract({ address: accountFactory, abi: factoryAbi, functionName: "getAddress", args: accountFactoryArgs(account.owner) }),
    fork.rpc.readContract({ address: account.address, abi: accountAbi, functionName: "isOwnerAddress", args: [account.owner] }),
  ]);
  if (!same(mapped, account.address)) throw new CopyCheckError("account-mapping");
  if (!ownerStillAuthorized) throw new CopyCheckError("wallet-owner");
  const signal = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint32" }], [trade.hash, trade.logIndex]));
  const previous = await journal.read(account.owner, decision.id);
  if (previous) {
    if (!same(previous.intent.account, account.address) || !same(previous.intent.target, policy)) {
      throw new CopyCheckError("journal-scope");
    }
    return recoverCopyOrder(fork, journal, account.owner, decision.id, previous);
  }
  const expiresAt = sourceSignalExpiresAt(trade.timestamp);
  if (guard) await guard(decision.revision, grant[5]);
  const assertFresh = () => {
    const at = now();
    const timeCheck = sourceSignalTimeCheck(trade.timestamp, at);
    if (timeCheck) throw new CopyCheckError(timeCheck);
    if (at >= quote.expiresAt * 1000) throw new CopyCheckError("quote-expired");
    if (BigInt(Math.floor(at / 1000)) >= grant[1]) throw new CopyCheckError("grant-expired");
  };
  if (same(grant[0], zeroAddress)) throw new CopyCheckError("grant-missing");
  if (!same(grant[0], executor)) throw new CopyCheckError("grant-executor");
  if (block.timestamp >= grant[1]) throw new CopyCheckError("grant-expired");
  assertFresh();
  if (fork.prepare && (grant[2] > pilotPerOrder || grant[3] > pilotTurnover || grant[1] > block.timestamp + pilotDuration)) {
    throw new CopyCheckError("grant-limits");
  }
  if (market[0].toLowerCase() !== quote.pool.toLowerCase() || quote.block > Number(block.number) ||
      (await fork.rpc.getBlock({ blockNumber: BigInt(quote.block) })).hash !== quote.blockHash) {
    throw new CopyCheckError("quote-market");
  }
  // The policy accepts its deadline second inclusive. Land strictly before source expiry.
  const sourceDeadline = BigInt(expiresAt / 1000) - BigInt(1);
  if (block.timestamp > sourceDeadline) throw new CopyCheckError("source-expired");
  const deadline = [BigInt(quote.expiresAt), grant[1] - BigInt(1), sourceDeadline].reduce((a, b) => a < b ? a : b);
  if (BigInt(quote.expiresAt) <= block.timestamp) throw new CopyCheckError("quote-expired");
  if (grant[1] - BigInt(1) <= block.timestamp) throw new CopyCheckError("grant-expired");
  const usdc = BigInt(quote.usdcRaw), tokenLimit = BigInt(quote.tokenLimitRaw);
  if (usdc > grant[2] || usdc > grant[3] - grant[4] ||
      usdc > BigInt(latest.strategy.tradeLimitRaw) || grant[3] > BigInt(latest.strategy.allocationRaw)) {
    throw new CopyCheckError("order-budget");
  }
  if (await fork.rpc.readContract({ address: policy, abi: forkPolicyAbi, functionName: "used", args: [account.address, signal] })) {
    throw new CopyCheckError("signal-consumed");
  }
  const current = await strategies.read(account.owner);
  if (current?.strategy.status !== "monitoring" || current.strategy.revision !== decision.revision) {
    throw new CopyCheckError("strategy-changed");
  }
  // Beta instant mode: the source trade was taken from the latest block, so re-verify its receipt right before executing.
  // A failure is thrown before any claim or broadcast and the next cycle retries until the signal expires.
  if (finalityLevel() === "latest" && !await sourceTradeStillConfirmed(fork.rpc, trade)) throw new CopyCheckError("source-unconfirmed");

  const sell = trade.side === "SELL";
  // ERC-8021 attribution, if configured. The journal stores the suffixed calldata, so recovery and receipt checks match it.
  const calldata = withBuilderSuffix(encodeFunctionData({ abi: forkPolicyAbi, functionName: "trade", args: [account.address,
    { token, sell, usdc, tokenLimit, deadline, sourceHash: trade.hash, sourceLogIndex: trade.logIndex, grantVersion: grant[5] }] }));
  assertFresh();
  const prepared = fork.prepare && await fork.prepare(executor, policy, calldata, assertFresh);
  const intent = { sender: executor, target: policy, calldata, account: account.address, pool: market[0], token,
    side: trade.side, maximumIn: String(sell ? tokenLimit : usdc), minimumOut: String(sell ? usdc : tokenLimit),
    preparedAtBlock: String(block.number) };
  // The prepaid execution fee covers a fixed number of executor orders per grant version.
  if (!await journal.reserveGrantOrder(account.owner, account.address, grant[5], decision.id, grantOrderLimit(grant[2], grant[3]))) {
    throw new CopyCheckError("grant-orders-exhausted");
  }
  const releaseUnsent = async () => {
    await journal.releaseUnsent(account.owner, decision.id, intent, prepared?.hash);
    await journal.releaseGrantOrder(account.owner, account.address, grant[5], decision.id);
  };
  if (!await journal.claim(account.owner, decision.id, intent)) return journal.read(account.owner, decision.id);
  if (prepared && !await journal.saveHash(account.owner, decision.id, prepared.hash)) throw new CopyCheckError("journal-conflict");
  const ready = await strategies.read(account.owner);
  if (ready?.strategy.status !== "monitoring" || ready.strategy.revision !== decision.revision) {
    await releaseUnsent();
    throw new CopyCheckError("strategy-changed");
  }
  let hash: Hash;
  try {
    if (guard) await guard(decision.revision, grant[5]);
    assertFresh();
    hash = prepared ? await prepared.broadcast() : await fork.send!(executor, policy, calldata);
  } catch (error) {
    // Only local deadline checks certify that broadcast did not start.
    if (error instanceof CopyCheckError && ["source-expired", "source-time-invalid", "quote-expired", "grant-expired", "strategy-changed"].includes(error.check)) {
      await releaseUnsent();
    }
    throw error;
  }
  if (prepared && hash !== prepared.hash) throw new CopyCheckError("broadcast-hash");
  if (!await journal.saveHash(account.owner, decision.id, hash)) throw new CopyCheckError("journal-conflict");
  return journal.read(account.owner, decision.id);
}

export async function processForkSignal(fork: CopyTransport,
  inputs: Omit<Parameters<typeof executeForkCopy>[1], "decision" | "trade">,
  source: Monitor | null, context: Parameters<typeof reviewNext>[4]) {
  const { account, strategies, journal } = inputs;
  const now = context.now ?? Date.now;
  const record = await strategies.read(account.owner);
  if (!record) return null;
  for (const decision of record.decisions ?? []) {
    if (decision.status !== "eligible") continue;
    const existing = await journal.read(account.owner, decision.id);
    if (!existing || !["awaiting-submission", "submitted", "unverified"].includes(existing.status)) continue;
    if (!same(existing.intent.account, account.address) || !same(existing.intent.target, inputs.policy)) {
      throw new CopyCheckError("journal-scope");
    }
    return { decision, order: await recoverCopyOrder(fork, journal, account.owner, decision.id, existing) };
  }
  if (record.strategy.status !== "monitoring" || source?.status !== "checked") return null;
  const expire = async (prior: CopyDecision, trade: SourceTrade) => {
    const { quote: _quote, ...reviewed } = prior;
    const error = new CopyCheckError("source-expired");
    const expiresAt = sourceSignalExpiresAt(trade.timestamp);
    const decision = await strategies.recordDecision(account.owner,
      { ...reviewed, checkedAt: Math.max(now(), expiresAt), status: "rejected", reason: error.message }, prior, expiresAt);
    if (!decision) throw error;
    return { decision, order: null };
  };
  const submit = async (decision: CopyDecision, trade: SourceTrade) => {
    try {
      return { decision, order: await executeForkCopy(fork, { ...inputs, decision, trade, now }) };
    } catch (error) {
      if (error instanceof CopyCheckError && error.check === "source-expired") return expire(decision, trade);
      throw error;
    }
  };
  const last = record.decisions?.[0];
  if (last?.status === "eligible") {
    const existing = await journal.read(account.owner, last.id);
    const trade = source.trades.find(item => item.hash === last.hash && item.logIndex === last.logIndex);
    if (last.revision === record.strategy.revision && trade && !existing && last.quote) {
      const at = now();
      if (at >= sourceSignalExpiresAt(trade.timestamp)) return expire(last, trade);
      const fresh = last.quote.expiresAt * 1000 > at;
      const reviewed = fresh ? last : await evaluateSignal(record, trade, context);
      const decision = fresh ? reviewed : reviewed && await strategies.recordDecision(account.owner, reviewed, last);
      if (!decision) return null;
      return decision.status === "eligible" ? submit(decision, trade) : { decision, order: null };
    }
  }
  const decision = await reviewNext(strategies, account.owner, record, source, context);
  if (!decision) return null;
  const trade = source.trades.find(item => item.hash === decision.hash && item.logIndex === decision.logIndex);
  return decision.status === "eligible" && trade ? submit(decision, trade) : { decision, order: null };
}
