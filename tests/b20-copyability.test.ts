import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { getAddress, zeroAddress } from "viem";
import { catalogSha256, catalogSymbol } from "../lib/b20/catalog";
import { dromos, settlement } from "../lib/b20/venues";
import { priceMoveBps } from "../lib/performance/copyability";
import { assessMarket } from "../lib/performance/market";
import { validRefreshTrades, type VerifiedRefreshTrade } from "../lib/wallet-refresh/model";

const token = getAddress("0xb20000000000000000000078ee7ce2fe4908108c");
const wallet = getAddress("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
const pool = getAddress("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
const hash = "0x" + "a".repeat(64);
const time = 1_800_000_000;

function market({ wrongFactory = false, changedBlock = false, noPool = false, tooMuchImpact = false } = {}) {
  const price = BigInt(10_000);
  const calls: { functionName: string; blockNumber: bigint }[] = [];
  const client = {
    async getChainId() { return 8453; },
    async getBlock(params: { blockNumber?: bigint }) {
      return { number: BigInt(100), hash: params.blockNumber && changedBlock ? "0x" + "b".repeat(64) : hash, timestamp: BigInt(time) };
    },
    async readContract(args: { functionName: string; address: string; blockNumber: bigint }) {
      calls.push(args);
      switch (args.functionName) {
        case "tickSpacings": return [50];
        case "getPool": return args.address === dromos.factory && !noPool ? pool : zeroAddress;
        case "balanceOf": return BigInt(50);
        case "liquidity": return BigInt(50_000);
        case "slot0": return [price, 0, 0, 0, 0, true];
        case "token0": return settlement.address;
        case "token1": return token;
        case "tickSpacing": return 50;
        case "factoryRegistry": return "0x7b2a2c12dc5ea2a31455952a05031c3e4bb28f3e";
        case "factory": return wrongFactory ? token : dromos.factory;
        default: throw new Error("Unexpected RPC method");
      }
    },
    async simulateContract(args: { functionName: string; args: [string, string] }) {
      if (args.functionName === "transfer") return { result: true };
      const buy = args.args[1] === settlement.address;
      const after = buy ? price - BigInt(tooMuchImpact ? 900 : 10) : price + BigInt(10);
      return { result: [buy ? BigInt(80) : BigInt(9_900_000), after, 0, BigInt(0)] };
    },
  };
  return { client: client as unknown as Parameters<typeof assessMarket>[0], calls };
}

test("market evidence requires a fresh same-block two-way quote and scoped transfer simulation", async () => {
  const { client, calls } = market();
  const result = await assessMarket(client, token, wallet, () => time + 10);
  assert.equal(result.status, "quoted");
  assert.equal(result.route?.sellUsdcOutRaw, "9900000");
  assert.equal(result.route?.buyPriceMoveBps, 20);
  assert.equal(result.transfer, "source-to-pool-simulated");
  assert.equal(result.transferAmountRaw, "50");
  assert.equal(result.execution, "requires-follower-simulation");
  assert.equal(result.slippageBps, null);
  assert(calls.every(row => row.blockNumber === BigInt(100)));
});

test("expired, reorganized, unverified, or excessive-impact routes stay unavailable for execution", async () => {
  const probe = (options?: Parameters<typeof market>[0]) => assessMarket(market(options).client, token, wallet, () => time + 5);
  assert.equal((await assessMarket(market().client, token, wallet, () => time + 60)).status, "stale");
  const changed = await probe({ changedBlock: true });
  assert.equal(changed.status, "stale");
  assert.equal(changed.route, null);
  assert.equal(changed.currentBalanceRaw, null);
  assert.equal((await probe({ wrongFactory: true })).status, "quote-unavailable");
  assert.equal((await probe({ noPool: true })).status, "no-supported-route");
  assert.equal((await probe({ tooMuchImpact: true })).status, "impact-too-high");
  assert.equal(priceMoveBps(BigInt(0), BigInt(1)), null);
});

test("catalog preserves the original checkpoint version and only admits its listed tokens", () => {
  const raw = readFileSync("data/b20-contracts-8453.json");
  assert.equal(createHash("sha256").update(raw).digest("hex"), catalogSha256);
  assert.equal(Object.keys(JSON.parse(raw.toString())).length, 435);
  assert.equal(catalogSymbol(token), "NVDAc");
  assert.equal(catalogSymbol(zeroAddress), undefined);
});

test("forward trade history requires exact settlement and FIFO totals and distinct in-range trades", () => {
  const sell: VerifiedRefreshTrade = { hash, block: 101, token: token.toLowerCase(), side: "SELL", settledUsdcRaw: "100", realizedRaw: "0" };
  const totals = { buys: 0, sells: 1, pricedSales: 1, volumeRaw: "100", realizedRaw: "0" };
  assert(validRefreshTrades([sell], totals, 100, 101));
  assert(!validRefreshTrades([sell, sell], totals, 100, 101));
  assert(!validRefreshTrades([sell], totals, 101, 101));
  assert(!validRefreshTrades([{ ...sell, realizedRaw: null }], totals, 100, 101));
  assert(!validRefreshTrades([sell], { ...totals, volumeRaw: "99" }, 100, 101));
});

test("the public wallet view keeps the original checkpoint inventory separate from verified settlements", async () => {
  const { GET } = await import("../app/api/v1/wallet-performance/route");
  const address = "0x3e1fe6c4e81b9f59912b0b9074e71dd2f1a61919";
  const response = await GET(new Request(`http://localhost/api/v1/wallet-performance?wallet=${address}`));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.record.wallet, address);
  assert.equal(body.importedCheckpoint.from, null);
  assert(body.importedCheckpoint.positions.some((row: { token: string }) => row.token === token.toLowerCase()));
  assert.equal(body.unrealizedPnl, "trusted-prices-unavailable");
  assert.equal(new Set(body.observedTrades.map((row: { hash: string }) => row.hash)).size, body.observedTrades.length);
});
