import "server-only";

import { erc20Abi, isAddressEqual } from "viem";
import { deployedCopyPolicy } from "@/lib/b20/copy-release";
import { settlement } from "@/lib/b20/venues";
import type { createBaseRpc } from "@/lib/base/rpc";
import { parseUsdcBudget } from "@/lib/performance/copy-plan";
import { TradingAccountError } from "./accounts";
import { accountAbi, buildAccountRequest, fundingAbi, type TradingAccount, type UnsignedAccountRequest } from "./account-model";
import { readOwnerPolicy } from "./owner-policy";

type Rpc = ReturnType<typeof createBaseRpc>;

// Web-only funding path. Funding is allowed while the primary wallet is the sole owner, or while the
// only other owner is the verified NVDAc copy policy (installed by a grant, even after that grant expired).
export async function prepareFunding(rpc: Rpc, account: TradingAccount, input: unknown): Promise<UnsignedAccountRequest> {
  const evidence = await readOwnerPolicy(rpc, account);
  if (evidence.snapshot.state !== "owner-only" && !evidence.ownerSet) {
    throw new TradingAccountError(409, "Funding requires the primary wallet as owner, with no owners other than the verified copy policy.");
  }
  const amount = typeof input === "string" ? parseUsdcBudget(input) : null;
  if (!amount) throw new TradingAccountError(400, "Enter a positive USDC amount with at most six decimals.");
  const { block } = evidence;
  const balance = await rpc.readContract({ address: settlement.address, abi: erc20Abi, functionName: "balanceOf",
    args: [account.owner], ...block });
  if (amount > balance) throw new TradingAccountError(409, "The amount exceeds the latest available USDC balance.");
  const result = await rpc.simulateContract({ account: account.owner, address: settlement.address, abi: fundingAbi,
    functionName: "transfer", args: [account.address, amount], ...block });
  if (!result.result) throw new TradingAccountError(409, "The USDC transfer did not pass simulation.");
  return buildAccountRequest(account, "fund", amount);
}

// True when the Smart Wallet has exactly two owners: the primary wallet and the verified copy policy.
// Wallet & Account then says "Copy policy installed" instead of "Other owners detected".
export async function policyIsOnlyExtraOwner(rpc: Rpc, account: TradingAccount) {
  const owns = (owner: `0x${string}`) => rpc.readContract({ address: account.address, abi: accountAbi, functionName: "isOwnerAddress", args: [owner] });
  try {
    const [count, primary, policy, executor] = await Promise.all([
      rpc.readContract({ address: account.address, abi: accountAbi, functionName: "ownerCount" }),
      owns(account.owner), owns(deployedCopyPolicy.address), owns(deployedCopyPolicy.executor)]);
    return count === BigInt(2) && primary && policy && !executor && !isAddressEqual(account.owner, deployedCopyPolicy.executor);
  } catch { return false; }
}
