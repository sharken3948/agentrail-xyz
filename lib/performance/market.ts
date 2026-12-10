import "server-only";

import { createPublicClient, erc20Abi, getAddress, http, parseAbi, zeroAddress, type Address } from "viem";
import { base } from "viem/chains";
import { aerodromeSlipstream, dromos, factoryAbi, poolIdentityAbi, settlement } from "@/lib/b20/venues";
import { boundedMarketFetch } from "./market-rpc-budget";
import { maxObservedPriceMoveBps, priceMoveBps, probeUsdcRaw, quoteLifetimeSeconds, type CopyabilityAssessment, type MarketRoute } from "./copyability";

// Official Slipstream deployments for Base. Dromos Metaquoter authenticates individual pools through its registry.
const aerodromeVenues = aerodromeSlipstream.map((venue, index) => ({ ...venue, quoter: getAddress([
  "0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0", "0x3d4C22254F86f64B7eC90ab8F7aeC1FBFD271c6C",
  "0x514c8B5f54112481E28028F1166Bd78501089259",
][index]), registry: null }));
const venues = [
  { ...dromos, quoter: "0x1dDfeC5058180C207F55BB77D95AcDd0d8227868", registry: "0x7b2a2c12dc5ea2a31455952a05031c3e4bb28f3e" },
  ...aerodromeVenues,
] as const;

const tiersAbi = parseAbi(["function tickSpacings() view returns (int24[])"]);
const poolAbi = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function liquidity() view returns (uint128)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 index, uint16 cardinality, uint16 cardinalityNext, bool unlocked)",
]);
const quoterAbi = parseAbi([
  "function quoteExactOutputSingle((address tokenIn, address tokenOut, uint256 amount, int24 tickSpacing, uint160 sqrtPriceLimitX96) params) returns (uint256 amountIn, uint160 sqrtPriceX96After, uint32 ticks, uint256 gasEstimate)",
  "function quoteExactOutputSingleV3(address pool, address tokenIn, uint256 amountOut, uint160 sqrtPriceLimitX96) returns (uint256 amountIn, uint160 sqrtPriceX96After, uint32 ticks)",
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, int24 tickSpacing, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 ticks, uint256 gasEstimate)",
  "function quoteExactInputSingleV3(address pool, address tokenIn, uint256 amountIn, uint160 sqrtPriceLimitX96) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 ticks)",
  "function factoryRegistry() view returns (address)",
]);
const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
const maxPools = 8;
const zero = BigInt(0);

export type MarketClient = ReturnType<typeof marketClient>;
function marketClient(endpoint: string) {
  return createPublicClient({
    chain: base,
    ccipRead: false,
    batch: { multicall: { batchSize: 4096 } },
    transport: http(endpoint, { timeout: 3_000, retryCount: 0, batch: { batchSize: 24 }, fetchFn: boundedMarketFetch(),
      maxResponseBodySize: 2 * 1024 * 1024, fetchOptions: { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000) } }),
  });
}

export async function findMarketPools(client: MarketClient, token: Address, blockNumber: bigint, scope?: "aerodrome") {
  const candidates = await Promise.allSettled((scope === "aerodrome" ? aerodromeVenues : venues).map(async venue => {
    const tiers = await client.readContract({ address: venue.factory, abi: tiersAbi, functionName: "tickSpacings", blockNumber });
    if (tiers.length > 16 || tiers.some(tier => tier <= 0)) throw new Error("Unsupported fee tiers.");
    return Promise.all(tiers.map(async tickSpacing => ({
      venue, tickSpacing, pool: await client.readContract({ address: venue.factory, abi: factoryAbi, functionName: "getPool",
        args: [token, settlement.address, tickSpacing], blockNumber }),
    })));
  }));
  const pools = candidates.flatMap(venue => venue.status === "fulfilled" ? venue.value : []).filter(row => row.pool !== zeroAddress);
  return { pools: pools.slice(0, maxPools), incomplete: candidates.some(row => row.status === "rejected") };
}

export async function inspectMarketPool(client: MarketClient, token: Address,
  { venue, pool, tickSpacing }: Awaited<ReturnType<typeof findMarketPools>>["pools"][number], blockNumber: bigint) {
  const [liquidity, slot, token0, token1, poolFactory, spacing, routerFactory, quoteAuthority] = await Promise.all([
    client.readContract({ address: pool, abi: poolAbi, functionName: "liquidity", blockNumber }),
    client.readContract({ address: pool, abi: poolAbi, functionName: "slot0", blockNumber }),
    client.readContract({ address: pool, abi: poolAbi, functionName: "token0", blockNumber }),
    client.readContract({ address: pool, abi: poolAbi, functionName: "token1", blockNumber }),
    client.readContract({ address: pool, abi: poolIdentityAbi, functionName: "factory", blockNumber }),
    client.readContract({ address: pool, abi: poolIdentityAbi, functionName: "tickSpacing", blockNumber }),
    client.readContract({ address: venue.router, abi: poolIdentityAbi, functionName: "factory", blockNumber }),
    venue.registry
      ? client.readContract({ address: venue.quoter, abi: quoterAbi, functionName: "factoryRegistry", blockNumber })
      : client.readContract({ address: venue.quoter, abi: poolIdentityAbi, functionName: "factory", blockNumber }),
  ]);
  if (!same(poolFactory, venue.factory) || spacing !== tickSpacing || !same(routerFactory, venue.factory) ||
      !same(quoteAuthority, venue.registry ?? venue.factory) || liquidity <= zero || !slot[5] ||
      !((same(token0, token) && same(token1, settlement.address)) ||
        (same(token1, token) && same(token0, settlement.address)))) return null;
  async function quote(tokenIn: Address, tokenOut: Address, amount: bigint, exactOutput = false) {
    const common = { tokenIn, tokenOut, tickSpacing, sqrtPriceLimitX96: zero };
    const context = { address: venue.quoter, abi: quoterAbi, blockNumber };
    const result = venue.registry
      ? await client.simulateContract({ ...context,
          functionName: exactOutput ? "quoteExactOutputSingleV3" : "quoteExactInputSingleV3", args: [pool, tokenIn, amount, zero] })
      : exactOutput
        ? await client.simulateContract({ ...context, functionName: "quoteExactOutputSingle", args: [{ ...common, amount }] })
        : await client.simulateContract({ ...context, functionName: "quoteExactInputSingle", args: [{ ...common, amountIn: amount }] });
    const [quotedAmount, price] = result.result;
    const move = priceMoveBps(slot[0], price);
    const directionValid = same(tokenIn, token0) ? price <= slot[0] : price >= slot[0];
    return quotedAmount > zero && move !== null && directionValid ? { amountOut: quotedAmount, move } : null;
  }
  return { venue, pool, tickSpacing, liquidity, quote };
}

export async function assessMarket(client: MarketClient, token: Address, wallet: Address | null,
  now = () => Math.floor(Date.now() / 1_000)): Promise<CopyabilityAssessment> {
  const result: CopyabilityAssessment = { chainId: 8453, token, wallet, status: "unavailable",
    settlementAsset: "USDC", buyUsdcInRaw: probeUsdcRaw, block: null, expiresAt: null, route: null,
    currentBalanceRaw: null, transfer: "unverified", transferAmountRaw: null, execution: "requires-follower-simulation", slippageBps: null };
  const checkedAt = now();
  try {
    const [chain, block] = await Promise.all([client.getChainId(), client.getBlock({ blockTag: "latest", includeTransactions: false })]);
    if (chain !== base.id || block.number === null || !Number.isSafeInteger(Number(block.number))) return result;
    const timestamp = Number(block.timestamp);
    result.block = { number: Number(block.number), hash: block.hash, timestamp };
    result.expiresAt = timestamp + quoteLifetimeSeconds;
    if (timestamp > checkedAt + 10 || result.expiresAt <= checkedAt) return { ...result, status: "stale" };
    const blockNumber = block.number;
    const balance = wallet ? client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf",
      args: [wallet], blockNumber }).catch(() => null) : Promise.resolve(null);

    const { pools, incomplete } = await findMarketPools(client, token, blockNumber);
    result.currentBalanceRaw = (await balance)?.toString() ?? null;
    if (result.currentBalanceRaw === "0") result.transfer = "no-balance";
    if (!pools.length) {
      if (now() >= result.expiresAt) return { ...result, status: "stale" };
      const end = await client.getBlock({ blockNumber, includeTransactions: false });
      if (end.hash !== block.hash) return { ...result, status: "stale", currentBalanceRaw: null, transfer: "unverified" };
      return { ...result, status: incomplete ? "unavailable" : "no-supported-route" };
    }

    const quotes = await Promise.allSettled(pools.map(async (candidate): Promise<MarketRoute | null> => {
      const market = await inspectMarketPool(client, token, candidate, blockNumber);
      if (!market) return null;
      const { venue, pool, tickSpacing, liquidity, quote } = market;
      const buy = await quote(settlement.address, token, BigInt(probeUsdcRaw));
      if (!buy) return null;
      const sell = await quote(token, settlement.address, buy.amountOut);
      return sell ? { factory: venue.factory, pool, router: venue.router, quoter: venue.quoter, tickSpacing,
        inRangeLiquidityRaw: String(liquidity), buyTokenOutRaw: String(buy.amountOut), sellTokenInRaw: String(buy.amountOut),
        sellUsdcOutRaw: String(sell.amountOut), buyPriceMoveBps: buy.move, sellPriceMoveBps: sell.move } : null;
    }));
    const routes = quotes.flatMap(row => row.status === "fulfilled" && row.value ? [row.value] : []);
    const route = routes.find(row => row.buyPriceMoveBps <= maxObservedPriceMoveBps && row.sellPriceMoveBps <= maxObservedPriceMoveBps);
    result.route = route ?? routes[0] ?? null;
    result.status = route ? "quoted" : routes.length ? "impact-too-high" : "quote-unavailable";
    if (result.route && wallet && result.currentBalanceRaw && BigInt(result.currentBalanceRaw) > zero) {
      const amount = BigInt(result.currentBalanceRaw), size = BigInt(result.route.sellTokenInRaw);
      const probe = amount < size ? amount : size;
      const transfer = await client.simulateContract({ account: wallet, address: token, abi: erc20Abi,
        functionName: "transfer", args: [getAddress(result.route.pool), probe], blockNumber }).catch(() => null);
      if (transfer?.result === true) {
        result.transfer = "source-to-pool-simulated";
        result.transferAmountRaw = String(probe);
      }
    }
    const end = await client.getBlock({ blockNumber, includeTransactions: false });
    if (end.hash !== block.hash || now() >= result.expiresAt) return { ...result, status: "stale", route: null,
      currentBalanceRaw: null, transfer: "unverified", transferAmountRaw: null };
    return result;
  } catch {
    return { ...result, status: "unavailable", route: null, currentBalanceRaw: null, transfer: "unverified", transferAmountRaw: null };
  }
}

export function configuredMarketClient() {
  const configured = process.env.AGENTRAIL_B20_MARKET_CHECK === "1" &&
    (process.env.AGENTRAIL_B20_MARKET_RPC_URL ?? process.env.BASE_RPC_URL);
  let endpoint: URL | undefined;
  try { if (configured) endpoint = new URL(configured); } catch { /* Configuration is unavailable. */ }
  if (endpoint?.protocol !== "https:" || endpoint.username || endpoint.password) return null;
  return marketClient(endpoint.href);
}

export async function checkMarket(token: Address, wallet: Address | null) {
  const client = configuredMarketClient();
  return client ? assessMarket(client, token, wallet) : null;
}
