import "server-only";

import { decodeEventLog, decodeFunctionData, erc20Abi, isAddressEqual, isHash, TransactionNotFoundError, TransactionReceiptNotFoundError, type Address, type Hex } from "viem";
import { settlement } from "@/lib/b20/venues";
import { b20Assets } from "@/lib/b20/assets";
import { deployedCopyPolicy } from "@/lib/b20/copy-release";
import type { createBaseRpc } from "@/lib/base/rpc";
import { parseUsdcBudget } from "@/lib/performance/copy-plan";
import { updateRecord, type AtomicStore } from "@/lib/storage/atomic";
import { parseBaseAddress } from "@/lib/wallets/model";
import { accountReadTag, settledTag } from "./finality";
import {
  accountAbi, accountChainId, accountFactory, accountFactoryArgs, accountImplementation, accountOwnerBytes, buildAccountRequest, factoryAbi, fundingAbi, parseNvdaWithdrawal,
  type AccountSnapshot, type Funding, type TradingAccount, type TradingAccountView, type UnsignedAccountRequest,
} from "./account-model";

type Rpc = ReturnType<typeof createBaseRpc>;
type Record = { account: TradingAccount; funding: Funding | null };
const key = (owner: Address) => "copy-account:v1:" + owner.toLowerCase();
const zero = BigInt(0);
const erc1967ImplementationSlot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

export class TradingAccountError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function createTradingAccounts(store: AtomicStore) {
  async function read(owner: Address): Promise<Record | null> {
    const { value } = await store.read(key(owner));
    if (!value) return null;
    const record = JSON.parse(value) as Record;
    if (!record.account || !parseBaseAddress(record.account.address) || !isAddressEqual(owner, record.account.owner)) {
      throw new Error("Trading account association is invalid.");
    }
    return record;
  }

  async function bind(owner: Address, rpc: Rpc) {
    const existing = await read(owner);
    if (existing) return existing.account;
    const block = await baseBlock(rpc, "safe");
    const [implementation, address] = await Promise.all([
      rpc.readContract({ address: accountFactory, abi: factoryAbi, functionName: "implementation", ...block }),
      rpc.readContract({ address: accountFactory, abi: factoryAbi, functionName: "getAddress", args: accountFactoryArgs(owner), ...block }),
    ]);
    if (!isAddressEqual(implementation, accountImplementation) || !parseBaseAddress(address) || isAddressEqual(owner, address)) {
      throw new Error("Coinbase factory verification failed.");
    }
    const proposed = { owner, address };
    return updateRecord<TradingAccount>(store, key(owner), value => {
      if (value) {
        const current = value as Record;
        if (!isAddressEqual(current.account.owner, owner) || !isAddressEqual(current.account.address, address)) {
          throw new Error("Trading account association conflict.");
        }
        return { result: current.account };
      }
      return { result: proposed, value: { account: proposed, funding: null } };
    });
  }

  return {
    read,
    bind,
    async reviewBalance(owner: Address, token: Address, rpc: Rpc) {
      const stored = await read(owner);
      if (!stored) return null;
      const { snapshot, block } = await readAccount(rpc, stored.account, undefined, "latest");
      const holding = snapshot.state === "owner-only" ? await rpc.readContract({
        address: token, abi: erc20Abi, functionName: "balanceOf", args: [stored.account.address], ...block,
      }) : zero;
      return { state: snapshot.state, cash: BigInt(snapshot.balanceRaw), holding };
    },
    async positions(owner: Address, rpc: Rpc) {
      const stored = await read(owner);
      if (!stored) return null;
      const { snapshot, block } = await readAccount(rpc, stored.account, undefined, accountReadTag());
      if (snapshot.state !== "owner-only" && snapshot.state !== "additional-owners") return null;
      const balances = await rpc.multicall({ ...block, allowFailure: false, contracts: b20Assets.flatMap(({ address }) => [
        { address, abi: erc20Abi, functionName: "balanceOf" as const, args: [stored.account.address] as const },
        { address, abi: erc20Abi, functionName: "decimals" as const },
      ]) });
      return { block: block.blockHash, positions: b20Assets.flatMap(({ address, symbol }, i) => {
        const balance = balances[i * 2], decimals = balances[i * 2 + 1];
        if (typeof balance !== "bigint" || typeof decimals !== "number") throw new Error("Invalid Base position data.");
        return balance > zero ? [{ token: address, symbol, balanceRaw: String(balance), decimals }] : [];
      }) };
    },
    async view(owner: Address, planned: string | undefined, rpc: Rpc, includeNvdaBalance = false): Promise<TradingAccountView> {
      const stored = await read(owner);
      if (!stored) return { wallet: owner, account: null, snapshot: null, funding: null };
      const onchain = await readAccount(rpc, stored.account, planned, accountReadTag()).catch(() => null);
      const snapshot = onchain?.snapshot ?? null;
      const nvdaBalance = includeNvdaBalance && onchain &&
        (snapshot?.state === "owner-only" || snapshot?.state === "additional-owners")
        ? await readNvdaBalance(rpc, stored.account.address, onchain.block).catch(() => null) : null;
      return { wallet: owner, account: stored.account, snapshot, funding: stored.funding,
        ...(nvdaBalance !== null && { nvdaBalanceRaw: String(nvdaBalance) }) };
    },
    async prepare(owner: Address, rpc: Rpc, action: unknown, input: unknown): Promise<UnsignedAccountRequest> {
      const stored = await read(owner);
      if (!stored) throw new TradingAccountError(409, "Create your trading account record first.");
      const { account } = stored;
      const block = await baseBlock(rpc, "latest");
      const [state, usdcBalance] = await Promise.all([
        readAccountOwnership(rpc, account, block),
        action === "fund" ? readUsdcBalance(rpc, owner, block) :
          action === "withdraw" ? readUsdcBalance(rpc, account.address, block) : zero,
      ]);
      if (action === "setup" && state === "setup-required") {
        const verification = await rpc.simulateContract({ account: owner, address: accountFactory, abi: factoryAbi,
          functionName: "createAccount", args: accountFactoryArgs(owner), ...block });
        if (!isAddressEqual(verification.result, account.address)) throw new Error("Setup simulation returned a different account.");
        return buildAccountRequest(account, "setup");
      }
      if (action === "setup") throw new TradingAccountError(409, "Your trading account is already deployed. Refresh its status.");
      if (state === "setup-required") throw new TradingAccountError(409, "Verify on-chain account setup before preparing funding or recovery.");
      if (state === "ownership-unverified") throw new TradingAccountError(409, "The primary wallet or implementation could not be verified.");
      if (action === "withdraw-nvdac") {
        const amount = parseNvdaWithdrawal(input);
        if (amount === null) throw new TradingAccountError(400, "Choose a positive NVDAc amount in raw units.");
        if (amount > await readNvdaBalance(rpc, account.address, block)) {
          throw new TradingAccountError(409, "The amount exceeds the latest NVDAc balance. Refresh your account.");
        }
        const request = buildAccountRequest(account, action, amount);
        await rpc.call({ account: owner, to: request.to, data: request.data, ...block });
        return request;
      }
      if (action === "revoke") {
        if (state !== "additional-owners") throw new TradingAccountError(409, "There is no additional owner to remove.");
        if (typeof input !== "string" || !/^\d{1,10}$/.test(input)) throw new TradingAccountError(400, "Enter a valid owner index.");
        const index = BigInt(input);
        const removed = await rpc.readContract({ address: account.address, abi: accountAbi, functionName: "ownerAtIndex", args: [index], ...block });
        if (!/^0x(?:[\da-f]{64}|[\da-f]{128})$/i.test(removed) || removed.toLowerCase() === accountOwnerBytes(owner).toLowerCase()) {
          throw new TradingAccountError(400, "Select another registered owner. Keep your primary wallet as owner.");
        }
        const request = buildAccountRequest(account, "revoke", index, removed);
        await rpc.call({ account: owner, to: request.to, data: request.data, ...block });
        return request;
      }
      if (action !== "fund" && action !== "withdraw") throw new TradingAccountError(400, "Choose a supported account action.");
      if (action === "fund" && state !== "owner-only") {
        throw new TradingAccountError(409, "Funding requires the primary wallet to be the only owner.");
      }
      const amount = typeof input === "string" ? parseUsdcBudget(input) : null;
      if (!amount) throw new TradingAccountError(400, "Enter a positive USDC amount with at most six decimals.");
      if (amount > usdcBalance) {
        throw new TradingAccountError(409, "The amount exceeds the latest available USDC balance.");
      }
      const request = buildAccountRequest(account, action, amount);
      if (action === "fund") {
        const result = await rpc.simulateContract({ account: owner, address: settlement.address, abi: fundingAbi,
          functionName: "transfer", args: [account.address, amount], ...block });
        if (!result.result) throw new TradingAccountError(409, "The USDC transfer did not pass simulation.");
      } else {
        await rpc.call({ account: owner, to: request.to, data: request.data, ...block });
      }
      return request;
    },
    async verifyFunding(owner: Address, input: unknown, rpc: Rpc) {
      const stored = await read(owner);
      if (!stored) throw new TradingAccountError(409, "Create your trading account record first.");
      if (typeof input !== "string" || !/^0x[0-9a-f]{64}$/i.test(input) || !isHash(input)) {
        throw new TradingAccountError(400, "Enter a valid Base transaction hash.");
      }
      const result = await checkFunding(rpc, stored.account, input.toLowerCase() as Hex);
      return updateRecord<Funding>(store, key(owner), value => {
        const current = value as Record;
        const previous = current.funding;
        if (previous?.hash === result.hash && previous.state !== "pending" && result.state === "pending") return { result: previous };
        return { result, value: { ...current, funding: result } };
      });
    },
  };
}

async function baseBlock(rpc: Rpc, blockTag: "safe" | "latest" | "finalized") {
  const [chain, block] = await Promise.all([rpc.getChainId(), rpc.getBlock({ blockTag })]);
  if (chain !== accountChainId || block.number === null || !block.hash) throw new Error("Base is unavailable.");
  return { blockHash: block.hash, requireCanonical: true } as const;
}

function readNvdaBalance(rpc: Rpc, address: Address, block: Awaited<ReturnType<typeof baseBlock>>) {
  return rpc.readContract({ address: deployedCopyPolicy.token.address, abi: erc20Abi,
    functionName: "balanceOf", args: [address], ...block });
}

function readUsdcBalance(rpc: Rpc, target: Address, block: Awaited<ReturnType<typeof baseBlock>>) {
  return rpc.readContract({ address: settlement.address,
    abi: erc20Abi, functionName: "balanceOf", args: [target], ...block });
}

async function readAccountOwnership(rpc: Rpc, { owner, address }: TradingAccount,
  block: Awaited<ReturnType<typeof baseBlock>>): Promise<AccountSnapshot["state"]> {
  const [code, implementation] = await Promise.all([
    rpc.getCode({ address, ...block }),
    rpc.getStorageAt({ address, slot: erc1967ImplementationSlot, ...block }),
  ]);
  if (!code || code === "0x") return "setup-required";
  if (implementation?.toLowerCase() !== accountOwnerBytes(accountImplementation).toLowerCase()) return "ownership-unverified";
  const [count, owns] = await Promise.all([
    rpc.readContract({ address, abi: accountAbi, functionName: "ownerCount", ...block }),
    rpc.readContract({ address, abi: accountAbi, functionName: "isOwnerAddress", args: [owner], ...block }),
  ]);
  if (!owns || count <= zero) return "ownership-unverified";
  return count === BigInt(1) ? "owner-only" : "additional-owners";
}

export async function readAccount(rpc: Rpc, account: TradingAccount, planned?: string, tag: "safe" | "latest" | "finalized" = "safe") {
  const block = await baseBlock(rpc, tag);
  const [state, primary, balance] = await Promise.all([
    readAccountOwnership(rpc, account, block), readUsdcBalance(rpc, account.owner, block), readUsdcBalance(rpc, account.address, block),
  ]);
  const budget = BigInt(planned ?? "0");
  const allocated = balance < budget ? balance : budget;
  const snapshot: AccountSnapshot = { state, block: block.blockHash, primaryUsdcRaw: String(primary), balanceRaw: String(balance),
    allocatedRaw: String(allocated), availableRaw: String(balance - allocated) };
  return { snapshot, block };
}

async function checkFunding(rpc: Rpc, { owner, address }: TradingAccount, hash: Hex): Promise<Funding> {
  if (await rpc.getChainId() !== accountChainId) throw new Error("Wrong chain.");
  const tx = await rpc.getTransaction({ hash }).catch(error => { if (error instanceof TransactionNotFoundError) return null; throw error; });
  if (!tx || !tx.to || tx.hash.toLowerCase() !== hash || !isAddressEqual(tx.from, owner) || !isAddressEqual(tx.to, settlement.address) || tx.value !== zero) {
    throw new TradingAccountError(422, "No matching direct USDC transfer from your wallet was found.");
  }
  const decoded = (() => {
    try { return decodeFunctionData({ abi: fundingAbi, data: tx.input }); }
    catch { return null; }
  })();
  if (!decoded || !isAddressEqual(decoded.args[0], address) || decoded.args[1] <= zero) {
    throw new TradingAccountError(422, "This transfer does not fund your trading account.");
  }
  const amount = decoded.args[1];
  const pending: Funding = { hash, amountRaw: String(amount), state: "pending" };
  if (!tx.blockHash || tx.blockNumber === null) return pending;
  const [receipt, finalized] = await Promise.all([
    rpc.getTransactionReceipt({ hash }).catch(error => { if (error instanceof TransactionReceiptNotFoundError) return null; throw error; }),
    rpc.getBlock({ blockTag: settledTag() }),
  ]);
  if (!receipt || finalized.number === null || receipt.blockNumber > finalized.number) return pending;
  const canonical = await rpc.getBlock({ blockNumber: receipt.blockNumber });
  if (!canonical.hash || canonical.hash !== receipt.blockHash || receipt.blockHash !== tx.blockHash ||
      receipt.transactionHash.toLowerCase() !== hash || receipt.blockNumber !== tx.blockNumber) return pending;
  if (receipt.status === "reverted") return { ...pending, state: "reverted" };
  const matches = receipt.logs.filter(log => {
    if (log.removed || log.blockHash !== receipt.blockHash || log.transactionHash?.toLowerCase() !== hash ||
        !isAddressEqual(log.address, settlement.address)) return false;
    try {
      const { args } = decodeEventLog({ abi: [fundingAbi[1]], data: log.data, topics: log.topics });
      return isAddressEqual(args.from, owner) && isAddressEqual(args.to, address) && args.value === amount;
    } catch { return false; }
  });
  if (matches.length !== 1) throw new TradingAccountError(422, "The receipt did not prove the expected USDC settlement.");
  return { ...pending, state: "confirmed" };
}
