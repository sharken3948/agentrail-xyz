import { encodeFunctionData, erc20Abi, isAddressEqual, type Address } from "viem";
import { routerAbi, settlement, slipstream } from "@/lib/b20/venues";
import { maxObservedPriceMoveBps, quoteLifetimeSeconds } from "./copyability";
import { copySlippageBps, limitCopyAmount, type CopyOrder, type CopyQuote } from "./copy-plan";
import { parseBaseAddress } from "@/lib/wallets/model";

const positive = /^[1-9]\d{0,77}$/;
const hexQuantity = /^0x[0-9a-f]{1,64}$/i;

export function reviewedCopyTransaction(order: CopyOrder, quote: CopyQuote, account: Address, now = Date.now()) {
  const action = quote.action;
  const token = parseBaseAddress(order.token);
  const quotedRouter = parseBaseAddress(quote.router);
  const router = quotedRouter && slipstream.find(venue => isAddressEqual(venue.router, quotedRouter))?.router;
  if (!action || !token || !router || !parseBaseAddress(quote.pool) || quote.side !== order.side || quote.usdcRaw !== order.amountRaw ||
      !positive.test(quote.usdcRaw) || !positive.test(quote.tokenRaw) || !positive.test(quote.tokenLimitRaw) ||
      quote.slippageBps !== copySlippageBps || !Number.isInteger(quote.impactBps) || quote.impactBps < 0 ||
      quote.impactBps > maxObservedPriceMoveBps || !Number.isInteger(quote.tickSpacing) ||
      quote.tickSpacing <= 0 || quote.tickSpacing > 8_388_607 || !Number.isSafeInteger(quote.block) || quote.block <= 0 ||
      !/^0x[0-9a-f]{64}$/i.test(quote.blockHash) || !Number.isSafeInteger(quote.blockTimestamp) ||
      quote.blockTimestamp * 1_000 > now + 10_000 ||
      quote.expiresAt !== quote.blockTimestamp + quoteLifetimeSeconds || quote.expiresAt * 1_000 <= now) return null;

  const { transaction } = action;
  const from = parseBaseAddress(transaction?.from);
  const target = parseBaseAddress(transaction?.to);
  if (!from || !target || !isAddressEqual(account, from) || transaction.chainId !== "0x2105" ||
      transaction.value !== "0x0" || ![transaction.gas, transaction.maxFeePerGas, transaction.maxPriorityFeePerGas].every(
        field => typeof field === "string" && hexQuantity.test(field)) ||
      BigInt(transaction.gas) === BigInt(0) || BigInt(transaction.maxFeePerGas) === BigInt(0) ||
      BigInt(transaction.maxPriorityFeePerGas) > BigInt(transaction.maxFeePerGas)) return null;

  const sell = order.side === "SELL";
  const usdc = BigInt(quote.usdcRaw);
  const limit = BigInt(quote.tokenLimitRaw);
  if (limit !== limitCopyAmount(BigInt(quote.tokenRaw), sell)) return null;
  const tokenIn = sell ? token : settlement.address;
  const tokenOut = sell ? settlement.address : token;
  try {
    const params = { tokenIn, tokenOut, tickSpacing: quote.tickSpacing, recipient: account,
      deadline: BigInt(quote.expiresAt), sqrtPriceLimitX96: BigInt(0) };
    if (action.kind === "approve" && quote.simulation === "approval-simulated" && isAddressEqual(tokenIn, target)) {
      const data = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [router, sell ? limit : usdc] });
      return data.toLowerCase() === transaction.data?.toLowerCase() ? transaction : null;
    }
    if (action.kind !== "swap" || quote.simulation !== "swap-simulated" || !isAddressEqual(router, target)) return null;
    const data = sell ? encodeFunctionData({ abi: routerAbi, functionName: "exactOutputSingle",
      args: [{ ...params, amountOut: usdc, amountInMaximum: limit }] }) :
      encodeFunctionData({ abi: routerAbi, functionName: "exactInputSingle",
        args: [{ ...params, amountIn: usdc, amountOutMinimum: limit }] });
    return data.toLowerCase() === transaction.data?.toLowerCase() ? transaction : null;
  } catch {
    return null;
  }
}
