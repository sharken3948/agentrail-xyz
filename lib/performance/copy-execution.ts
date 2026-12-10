import "server-only";

import { encodeFunctionData, erc20Abi, numberToHex, type Address, type Hex } from "viem";
import { base } from "viem/chains";
import { estimateL1Fee } from "viem/op-stack";
import { routerAbi, settlement } from "@/lib/b20/venues";
import { copySlippageBps, limitCopyAmount, type CopyQuote } from "./copy-plan";
import { maxObservedPriceMoveBps, quoteLifetimeSeconds } from "./copyability";
import { findMarketPools, inspectMarketPool, type MarketClient } from "./market";

const zero = BigInt(0);
export async function quoteCopyExecution(client: MarketClient, token: Address, usdc: bigint, sell: boolean,
  follower: Address | null, sourceHolding: Address | null, now = () => Math.floor(Date.now() / 1000), scope?: "aerodrome",
  policyMarket?: { pool: Address; router: Address }):
  Promise<{ quote: CopyQuote } | { code: string; error: string }> {
  try {
    const [chain, block] = await Promise.all([client.getChainId(), client.getBlock({ blockTag: "latest" })]);
    if (chain !== base.id || block.number === null || !block.hash) return { code: "market-unavailable", error: "Base market data is unavailable." };
    const blockNumber = block.number;
    const expiresAt = Number(block.timestamp) + quoteLifetimeSeconds;
    if (expiresAt <= now() || Number(block.timestamp) > now() + 10) return { code: "stale", error: "The Base quote is stale." };
    const balanceOf = (address: Address, owner: Address) => client.readContract({
      address, abi: erc20Abi, functionName: "balanceOf", args: [owner], blockNumber,
    });

    const [market, tokenDecimals, sourceBalance] = await Promise.all([
      findMarketPools(client, token, blockNumber, scope),
      client.readContract({ address: token, abi: erc20Abi, functionName: "decimals", blockNumber }),
      sourceHolding ? balanceOf(token, sourceHolding) : null,
    ]);
    if (sourceBalance === zero) return { code: "source-holding-unavailable", error: "The agent no longer holds this token at the checked Base block." };
    if (!market.pools.length) return { code: market.incomplete ? "market-unavailable" : "unsupported-route", error: market.incomplete ? "Direct USDC routes could not be verified."
      : "This token has no direct USDC pool on the supported factories." };

    const tokenIn = sell ? token : settlement.address;
    const tokenOut = sell ? settlement.address : token;
    const pools = policyMarket ? market.pools.filter(candidate => candidate.pool.toLowerCase() === policyMarket.pool.toLowerCase() &&
      candidate.venue.router.toLowerCase() === policyMarket.router.toLowerCase() && candidate.tickSpacing === 10) : market.pools;
    const candidates = await Promise.allSettled(pools.map(async candidate => {
      const pool = await inspectMarketPool(client, token, candidate, blockNumber);
      if (!pool) return null;
      const quote = await pool.quote(tokenIn, tokenOut, usdc, sell);
      return quote ? { ...candidate, liquidity: pool.liquidity, amount: quote.amountOut, impact: quote.move } : null;
    }));
    const verified = candidates.flatMap(result => result.status === "fulfilled" && result.value ? [result.value] : []);
    const routes = verified.filter(route => route.impact <= maxObservedPriceMoveBps).sort((a, b) => {
      if (a.amount === b.amount) return a.impact - b.impact;
      return (a.amount < b.amount) === sell ? -1 : 1;
    });
    if (!routes.length) return { code: verified.length ? "price-impact-limit" : "quote-unavailable", error: verified.length ? "The quote exceeds the 5% pool price movement limit."
      : "This amount has no verified execution quote on the supported direct USDC routes." };

    const [nativeBalance, inputBalance] = follower ? await Promise.all([
      client.getBalance({ address: follower, blockNumber }), balanceOf(tokenIn, follower),
    ]) : [zero, zero];
    const deadline = BigInt(expiresAt);
    let best: CopyQuote | undefined;
    let feesPromise: Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> | undefined;
    for (const route of routes) {
      const tokenLimit = limitCopyAmount(route.amount, sell);
      const quote: CopyQuote = {
        side: sell ? "SELL" : "BUY", usdcRaw: String(usdc), tokenRaw: String(route.amount), tokenLimitRaw: String(tokenLimit),
        tokenDecimals, impactBps: route.impact, slippageBps: copySlippageBps, block: Number(blockNumber), expiresAt,
        blockHash: block.hash, blockTimestamp: Number(block.timestamp), inRangeLiquidityRaw: String(route.liquidity),
        simulation: follower ? "blocked" : "not-requested",
        tickSpacing: route.tickSpacing, pool: route.pool, router: route.venue.router, readiness: "Connect a Base wallet to check execution.",
      };
      best ??= quote;
      if (!follower) break;
      const inputLimit = sell ? tokenLimit : usdc;
      if (inputBalance < inputLimit) {
        quote.readiness = sell ? "Your wallet lacks the tokens required for this sale, including slippage."
          : "Your wallet has insufficient Base USDC for this purchase.";
        continue;
      }
      if (nativeBalance === zero) {
        quote.readiness = "Your wallet needs Base ETH for network fees.";
        break;
      }
      try {
        const allowance = await client.readContract({ address: tokenIn, abi: erc20Abi, functionName: "allowance",
          args: [follower, quote.router], blockNumber });
        const params = { tokenIn, tokenOut, tickSpacing: route.tickSpacing, recipient: follower, deadline, sqrtPriceLimitX96: zero };
        let to: Address = quote.router;
        let data: Hex;
        let kind: "approve" | "swap";
        if (allowance < inputLimit) {
          if (best.action?.kind === "approve") continue;
          to = tokenIn;
          kind = "approve";
          const args = [quote.router, inputLimit] as const;
          const approval = await client.simulateContract({ address: to, abi: erc20Abi, functionName: "approve",
            args, account: follower, blockNumber });
          if (!approval.result) throw new Error("Approval reverted");
          data = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args });
        } else {
          kind = "swap";
          const context = { address: to, abi: routerAbi, account: follower, blockNumber };
          const swap = sell
            ? { functionName: "exactOutputSingle" as const, args: [{ ...params, amountOut: usdc, amountInMaximum: tokenLimit }] as const }
            : { functionName: "exactInputSingle" as const, args: [{ ...params, amountIn: usdc, amountOutMinimum: tokenLimit }] as const };
          const simulated = await client.simulateContract<typeof routerAbi, typeof swap.functionName, typeof swap.args, undefined, Address>(
            { ...context, ...swap },
          );
          if (sell ? simulated.result <= zero || simulated.result > tokenLimit : simulated.result < tokenLimit) {
            throw new Error("Swap outside slippage limit");
          }
          data = encodeFunctionData({ abi: routerAbi, ...swap });
        }
        const tx = { account: follower, to, data, value: zero } as const;
        const [estimatedGas, fees, l1Fee] = await Promise.all([
          client.estimateGas(tx), (feesPromise ??= client.estimateFeesPerGas({ type: "eip1559" })), estimateL1Fee(client, tx),
        ]);
        const gas = (estimatedGas * BigInt(120) + BigInt(99)) / BigInt(100);
        if (nativeBalance < gas * fees.maxFeePerGas + l1Fee * BigInt(2)) {
          quote.readiness = "Your wallet has insufficient Base ETH for estimated network fees.";
          continue;
        }
        quote.readiness = kind === "swap" ? "Swap simulated successfully for your wallet."
          : "Exact token approval simulated. A fresh swap simulation is required after approval confirms.";
        quote.simulation = kind === "swap" ? "swap-simulated" : "approval-simulated";
        quote.action = { kind, transaction: {
          from: follower, to, data, value: "0x0", chainId: "0x2105", gas: numberToHex(gas),
          maxFeePerGas: numberToHex(fees.maxFeePerGas), maxPriorityFeePerGas: numberToHex(fees.maxPriorityFeePerGas),
        } };
        if (kind === "swap") {
          best = quote;
          break;
        }
        // Prefer an executable swap on another verified route over requesting a new allowance.
        if (!best.action) best = quote;
      } catch {
        quote.readiness = "The transaction could not be simulated or its fees could not be verified.";
      }
    }
    const canonical = await client.getBlock({ blockNumber });
    if (canonical.hash !== block.hash || now() >= expiresAt) return { code: "stale", error: "The Base quote expired or its block changed. Request a fresh quote." };
    return best ? { quote: best } : { code: "unsupported-route", error: "No supported route was available." };
  } catch {
    return { code: "market-unavailable", error: "Live Base data is unavailable. Request a fresh quote." };
  }
}
