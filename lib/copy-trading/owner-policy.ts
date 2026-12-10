import "server-only";

import { isAddressEqual, keccak256, zeroAddress, type Address } from "viem";
import { deployedCopyPolicy } from "@/lib/b20/copy-release";
import type { createBaseRpc } from "@/lib/base/rpc";
import { parseUsdcBudget } from "@/lib/performance/copy-plan";
import { TradingAccountError, readAccount } from "./accounts";
import { accountAbi, buildPolicyRequest, grantAbi, grantDurations, grantExecutionFee, parseGrantDuration, pilotDuration,
  pilotPerOrder, pilotTurnover, type TradingAccount, type TradingAccountView } from "./account-model";
import type { Strategy } from "./model";
import { settledTag } from "./finality";

type Rpc = ReturnType<typeof createBaseRpc>;
export async function readOwnerPolicy(rpc: Rpc, account: TradingAccount, tag: "latest" | "finalized" = "latest") {
  const { snapshot, block } = await readAccount(rpc, account, undefined, tag);
  if (snapshot.state !== "owner-only" && snapshot.state !== "additional-owners") {
    throw new TradingAccountError(409, "Verify Smart Wallet setup and primary ownership first.");
  }
  const policy = deployedCopyPolicy.address;
  const [runtime, anchor, installed, executorIsOwner, grant] = await Promise.all([
    rpc.getCode({ address: policy, ...block }),
    rpc.getBlock({ blockHash: block.blockHash }),
    rpc.readContract({ address: account.address, abi: accountAbi, functionName: "isOwnerAddress", args: [policy], ...block }),
    rpc.readContract({ address: account.address, abi: accountAbi, functionName: "isOwnerAddress", args: [deployedCopyPolicy.executor], ...block }),
    rpc.readContract({ address: policy, abi: grantAbi, functionName: "grants", args: [account.address], ...block }),
  ]);
  if (!runtime || keccak256(runtime) !== deployedCopyPolicy.runtimeHash || anchor.hash !== block.blockHash) {
    throw new TradingAccountError(409, "The Base NVDAc policy runtime could not be verified.");
  }
  const ownerSet = installed && !executorIsOwner && !isAddressEqual(account.owner, deployedCopyPolicy.executor) &&
    await rpc.readContract({ address: account.address, abi: accountAbi, functionName: "ownerCount", ...block }) === BigInt(2);
  return { snapshot, block, timestamp: anchor.timestamp, installed, ownerSet, grant };
}

export function liveGrant(evidence: Awaited<ReturnType<typeof readOwnerPolicy>>, strategy: Strategy) {
  const { ownerSet, timestamp, grant } = evidence;
  const [executor, expiry, perOrder, total, used, version] = grant;
  if (!ownerSet || !isAddressEqual(executor, deployedCopyPolicy.executor) || expiry <= timestamp || expiry > timestamp + pilotDuration ||
      perOrder <= BigInt(0) || perOrder > total || perOrder > pilotPerOrder || total > pilotTurnover || total <= used ||
      perOrder > BigInt(strategy.tradeLimitRaw) || total > BigInt(strategy.allocationRaw)) {
    throw new TradingAccountError(409, "A current NVDAc grant within the saved strategy limits is required.");
  }
  return { grantVersion: String(version), expiresAt: Number(expiry) * 1000 };
}

export async function prepareOwnerPolicy(rpc: Rpc, account: TradingAccount, action: "grant" | "revoke-grant",
  strategy?: Strategy, input?: unknown) {
  const evidence = await readOwnerPolicy(rpc, account);
  if (action === "revoke-grant") {
    const request = buildPolicyRequest(account);
    await rpc.call({ account: account.owner, to: request.to, data: request.data, ...evidence.block });
    return request;
  }
  if (!strategy || strategy.status === "monitoring" ||
      (evidence.snapshot.state !== "owner-only" && !evidence.ownerSet) ||
      isAddressEqual(account.owner, deployedCopyPolicy.executor)) {
    throw new TradingAccountError(409, "Stop monitoring and verify the primary owner and the policy owner set first.");
  }
  const fields = input as { perOrder?: unknown; total?: unknown; duration?: unknown } | null;
  const duration = parseGrantDuration(fields?.duration);
  if (!duration) throw new TradingAccountError(400, "Choose a grant duration of 1h, 6h, 12h or 24h.");
  const perOrder = typeof fields?.perOrder === "string" ? parseUsdcBudget(fields.perOrder) : null;
  const total = typeof fields?.total === "string" ? parseUsdcBudget(fields.total) : null;
  if (!perOrder || !total || total < perOrder || perOrder > pilotPerOrder || total > pilotTurnover ||
      perOrder > BigInt(strategy.tradeLimitRaw) || total > BigInt(strategy.allocationRaw)) {
    throw new TradingAccountError(400, "Enter positive USDC limits within the saved strategy and pilot caps of 1 per order and 2 total.");
  }
  const fee = grantExecutionFee(perOrder, total);
  // The prepaid fee counts inside the pilot turnover cap.
  if (total + fee > pilotTurnover) {
    throw new TradingAccountError(400, "The cumulative limit plus the execution fee must stay within 2 USDC.");
  }
  // The fee leaves the Smart Wallet in the grant batch. The allocation must remain afterwards.
  if (BigInt(evidence.snapshot.balanceRaw) < BigInt(strategy.allocationRaw) + fee) {
    throw new TradingAccountError(409, "Fund the Smart Wallet with the saved allocation plus the execution fee before granting.");
  }
  const request = buildPolicyRequest(account, { perOrderRaw: String(perOrder), totalRaw: String(total),
    expiry: Number(evidence.timestamp) + grantDurations[duration], install: !evidence.installed, feeRaw: String(fee) });
  await rpc.call({ account: account.owner, to: request.to, data: request.data, ...evidence.block });
  return request;
}

export async function ownerGrantView(rpc: Rpc, account: TradingAccount): Promise<NonNullable<TradingAccountView["grant"]>> {
  const { grant, installed, timestamp, ownerSet } = await readOwnerPolicy(rpc, account, settledTag());
  const [executor, expiry, perOrder, total, used, version] = grant;
  if (isAddressEqual(executor, zeroAddress)) return { state: version > BigInt(0) ? "revoked" : "missing", installed };
  const terms = { expiry: Number(expiry), perOrderRaw: String(perOrder), totalRaw: String(total), install: false };
  const state = expiry <= timestamp || Number(expiry) * 1000 <= Date.now() ? "expired" : used >= total ? "spent" :
    ownerSet && isAddressEqual(executor, deployedCopyPolicy.executor) ? "confirmed" : "unavailable";
  return { state, executor, installed, terms, usedRaw: String(used) };
}
