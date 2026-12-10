import "server-only";

import { erc20Abi, isAddressEqual, type Address, type Hash } from "viem";
import { copyReleaseAsset } from "@/lib/b20/copy-release";
import { transferEvent } from "@/lib/b20/evidence";
import type { createBaseRpc } from "@/lib/base/rpc";
import type { CopyOrder } from "./order-journal";

type Confirmed = Extract<CopyOrder, { status: "confirmed" }>;
type Rpc = ReturnType<typeof createBaseRpc>;
export type RealizedCopyPnl = { token: Address; symbol: string; usdcRaw: string; through: string };
const zero = BigInt(0);

// Cost basis starts at a canonical zero balance. Every intervening token movement must
// match a confirmed fill. Manual transfers, truncated history, and gaps suppress PnL.
export async function proveRealizedCopyPnl(rpc: Rpc, account: Address, orders: Confirmed[]): Promise<RealizedCopyPnl[]> {
  const result: RealizedCopyPnl[] = [];
  if (!orders.some(order => order.intent.side === "SELL")) return result;
  for (const token of new Set(orders.map(order => order.intent.token))) {
    const asset = copyReleaseAsset(token);
    if (asset?.marketStatus !== "PASS") continue;
    const fills = orders.filter(order => isAddressEqual(order.intent.token, token));
    if (!fills.some(order => order.intent.side === "SELL") ||
      fills.some(order => !isAddressEqual(order.intent.account, account) || !order.outcome.blockNumber)) continue;
    const blocks = fills.map(order => Number(order.outcome.blockNumber));
    if (blocks.some(block => !Number.isSafeInteger(block) || block < 2) || new Set(blocks).size !== blocks.length) continue;
    const start = Math.min(...blocks), end = Math.max(...blocks);
    if (end - start >= 500) continue;
    try {
      const readBlock = (height: number) => rpc.getBlock({ blockNumber: BigInt(height) });
      const filter = { address: token, event: transferEvent, fromBlock: BigInt(start), toBlock: BigInt(end), strict: true } as const;
      const [opening, ...rest] = await Promise.all([
        readBlock(start - 1), Promise.all(blocks.map(readBlock)), rpc.getLogs({ ...filter, args: { from: account } }),
        rpc.getLogs({ ...filter, args: { to: account } }),
      ]);
      const [canonical, outgoing, incoming] = rest;
      const closing = canonical[blocks.indexOf(end)];
      if (!opening.hash || !closing.hash || canonical.some((block, index) => block.hash !== fills[index].outcome.blockHash)) continue;
      const balanceAt = (blockHash: Hash) => rpc.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf",
        args: [account], blockHash, requireCanonical: true });
      if (await balanceAt(opening.hash) !== zero) continue;
      const moved = new Map<Hash, bigint>();
      const seen = new Set<string>();
      let valid = true;
      for (const log of [...outgoing, ...incoming]) {
        const fill = fills.find(order => order.hash === log.transactionHash);
        const id = log.blockHash + ":" + log.logIndex;
        const debit = isAddressEqual(log.args.from, account), credit = isAddressEqual(log.args.to, account);
        if (!fill || log.removed || log.logIndex === null || log.blockHash !== fill.outcome.blockHash ||
          !isAddressEqual(log.address, token) || seen.has(id) || debit === credit || debit !== (fill.intent.side === "SELL")) {
          valid = false;
          break;
        }
        seen.add(id);
        moved.set(fill.hash, (moved.get(fill.hash) ?? zero) + log.args.value);
      }
      if (!valid) continue;
      let units = zero, cost = zero, pnl = zero;
      for (const fill of fills.sort((a, b) => Number(a.outcome.blockNumber) - Number(b.outcome.blockNumber))) {
        const selling = fill.intent.side === "SELL";
        const tokenAmount = BigInt(selling ? fill.outcome.inputRaw : fill.outcome.outputRaw);
        const usdc = BigInt(selling ? fill.outcome.outputRaw : fill.outcome.inputRaw);
        if (tokenAmount <= zero || usdc <= zero || moved.get(fill.hash) !== tokenAmount || selling && tokenAmount > units) {
          valid = false;
          break;
        }
        if (selling) {
          const basis = cost * tokenAmount / units;
          pnl += usdc - basis;
          units -= tokenAmount;
          cost -= basis;
        } else {
          units += tokenAmount;
          cost += usdc;
        }
      }
      if (valid && await balanceAt(closing.hash) === units) {
        result.push({ token, symbol: asset.symbol, usdcRaw: String(pnl), through: String(end) });
      }
    } catch { /* Incomplete Base evidence leaves this token's cost basis unavailable. */ }
  }
  return result;
}
