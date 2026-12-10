import assert from "node:assert/strict";
import test from "node:test";
import { GET as activity } from "../app/api/v1/b20/followed-activity/route";
import { GET as quote } from "../app/api/v1/b20/copy-quote/route";
import { GET as performance } from "../app/api/v1/wallet-performance/route";

function request(params: Record<string, string>) {
  return new Request("http://localhost/?" + new URLSearchParams(params));
}

const sourceWallet = "0x26542d0bc93a63c141a21956337f18773b237882";
const sourceToken = "0xb200000000000000000000c2e324d24d7eecd1fb";

test("directory includes every historically verified wallet, including profiles without trades", async () => {
  const response = await performance(request({ view: "verified", sort: "trades" }));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.chainId, 8453);
  assert.equal(body.source, "historical-snapshot");
  assert.equal(body.wallets.length, 87);
  assert(body.wallets.some((row: { verifiedBuys: number; verifiedSells: number }) => row.verifiedBuys + row.verifiedSells === 0));
  assert.deepEqual(body.wallets.find((row: { wallet: string }) => row.wallet === sourceWallet)?.agentIds, ["17878"]);
  assert(!JSON.stringify(body).match(/"payer"|"requester"|"session"|"followList"/));
});

test("detail and activity return identity and settlement evidence with scoped coverage", async () => {
  const [profile, history] = await Promise.all([performance(request({ wallet: sourceWallet })), activity(request({ wallet: sourceWallet }))]);
  assert.equal(profile.status, 200);
  assert.equal(history.status, 200);
  const detail = await profile.json();
  const feed = await history.json();
  assert.equal(detail.identityEvidence.status, "historically-verified");
  assert.deepEqual(detail.identityEvidence.bindings, detail.record.performance.agents);
  assert.equal(detail.coverage.fullChainCompleteness, false);
  assert.equal(feed.coverage.fullChainCompleteness, false);
  assert.equal(detail.record.performance.volume, detail.record.performance.trades.reduce(
    (total: number, row: { usdc: number }) => total + row.usdc, 0));
  assert(feed.trades.some((row: { side: string }) => row.side === "BUY"));
  assert(feed.trades.some((row: { side: string }) => row.side === "SELL"));
  assert(!JSON.stringify(feed).match(/"payer"|"requester"|"session"|"followList"/));
});

test("quote parameters fail closed before RPC on conflicting amounts, wrong directions and absent evidence", async () => {
  const params = { wallet: sourceWallet, token: sourceToken, budgetUsdc: "1.25", side: "BUY", reviewOnly: "1" };
  const invalidInputs: Record<string, string>[] = [
    { side: "hold" }, { amountRaw: "1250000" }, { budgetUsdc: "1.0000001" }, { reviewOnly: "0" },
  ];
  for (const invalid of invalidInputs) {
    const response = await quote(request({ ...params, ...invalid }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "invalid-request");
  }
  const unsupported = await quote(request({ ...params, token: "0x1111111111111111111111111111111111111111" }));
  assert.equal(unsupported.status, 404);
  assert.equal((await unsupported.json()).code, "unsupported-asset");
  const wrongDirection = await quote(request({
    ...params, side: "SELL", token: "0xb200000000000000000000f720c26062bc3067da",
    tradeHash: "0x8d120893f5ebf69e92bd46025e251a20a0c806741c56d4fced115f592f995135",
  }));
  assert.equal(wrongDirection.status, 404);
  assert.equal((await wrongDirection.json()).code, "source-evidence-unavailable");
});

test("public market operations share a bounded concurrent admission window", async () => {
  const { marketAdmission } = await import("../lib/performance/market-admission");
  const { createMemoryStore } = await import("../lib/storage/atomic");
  const backend = createMemoryStore();
  const route = marketAdmission(backend);
  const probe = marketAdmission(backend);
  let finish!: () => void;
  const release = new Promise<void>(resolve => { finish = resolve; });
  const waiting = [route(async () => { await release; return new Response(); }),
    probe(async () => { await release; return new Response(); })];
  try {
    const blocked = await route(async () => { assert.fail("Provider work started above the concurrency limit"); });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("retry-after"), "5");
  } finally {
    finish();
    await Promise.all(waiting);
  }
  assert.equal((await probe(async () => new Response())).status, 200);
});

test("market HEAD requests return without initiating an RPC quote", async () => {
  const [{ HEAD: quoteHead }, { HEAD: probeHead }] = await Promise.all([
    import("../app/api/v1/b20/copy-quote/route"),
    import("../app/api/v1/b20/copyability/route"),
  ]);
  assert.equal(quoteHead().status, 405);
  assert.equal(probeHead().headers.get("allow"), "GET");
});
