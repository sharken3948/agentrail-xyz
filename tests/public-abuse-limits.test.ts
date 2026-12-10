import assert from "node:assert/strict";
import test from "node:test";
import { marketAdmission } from "../lib/performance/market-admission";
import { boundedMarketFetch } from "../lib/performance/market-rpc-budget";
import { createAdmission } from "../lib/storage/admission";
import { createMemoryStore } from "../lib/storage/atomic";
import { createPublicWalletReader } from "../lib/wallet-refresh/public-evidence";
import type { RefreshJobs } from "../lib/wallet-refresh/jobs";
import { createRefreshRoute } from "../lib/wallet-refresh/route";

test("separate function instances share the market work ceiling and release it after completion", async () => {
  const shared = createMemoryStore();
  const one = marketAdmission(shared, createMemoryStore());
  const two = marketAdmission(shared, createMemoryStore());
  const three = marketAdmission(shared, createMemoryStore());
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const tasks = [one(async () => { await hold; return new Response(); }),
    two(async () => { await hold; return new Response(); })];
  try {
    const blocked = await three(async () => assert.fail("Started provider work beyond the shared ceiling"));
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("retry-after"), "5");
  } finally { release(); await Promise.all(tasks); }
  assert.equal((await three(async () => new Response())).status, 200);
});

test("the durable daily budget survives fresh limiter instances and resets on the store's UTC day", async () => {
  let now = 86_400_000 - 5_000;
  const store = createMemoryStore(() => now);
  const make = () => createAdmission(store, "fixture", { requestsPerDay: 2, concurrency: 1, leaseMs: 2000 });
  for (let index = 0; index < 2; index++) {
    const slot = await make()();
    assert(slot.release);
    await slot.release();
  }
  assert.equal((await make()()).retry, 5);
  now += 5_000;
  assert((await make()()).release);
});

test("a batch reserves each RPC method before using transport", async () => {
  let sends = 0;
  const fetcher = boundedMarketFetch(async () => { sends++; return new Response(); }, 3);
  const item = { method: "eth_call" };
  await fetcher("https://rpc.invalid", { body: JSON.stringify([item, item]) });
  assert.throws(() => fetcher("https://rpc.invalid", { body: JSON.stringify([item, item]) }), /budget exhausted/);
  await fetcher("https://rpc.invalid", { body: JSON.stringify(item) });
  assert.throws(() => fetcher("https://rpc.invalid", { body: JSON.stringify(item) }), /budget exhausted/);
  assert.throws(() => fetcher("https://rpc.invalid", { body: JSON.stringify({ method: "personal_sign" }) }), /Unsupported/);
  assert.equal(sends, 2);
});

test("public wallet reads join in flight and reuse a bounded snapshot while execution reads bypass it", async () => {
  let now = 1;
  let reads = 0;
  const read = createPublicWalletReader(() => now);
  const jobs = { async publicEvidence() { reads++; return { forward: null, published: null }; } } as unknown as RefreshJobs;
  const first = read(jobs, "wallet");
  assert.equal(read(jobs, "wallet"), first);
  await first;
  assert.equal(reads, 1);
  await read(jobs, "wallet", true);
  assert.equal(reads, 2);
  now += 15_000;
  await read(jobs, "wallet");
  assert.equal(reads, 3);
});

test("an anonymous hosted caller with a crafted requester cookie cannot reach admission, public existence probes or job pinning", async () => {
  const origin = "https://preview.example";
  const wallet = "0x" + "a".repeat(40);
  const forbidden = async () => assert.fail("Unexpected durable storage work");
  const jobs = { publicEvidence: forbidden, request: forbidden, privateJob: forbidden } as unknown as RefreshJobs;
  const routes = createRefreshRoute({ origin, jobs, checkout: { store: { read: forbidden, swap: forbidden }, gate: forbidden },
    hosted: { canReadWallet: value => value === wallet, authorize: () => false } });
  const headers = { host: "preview.example", origin, "content-type": "application/json",
    "x-forwarded-for": "::1", cookie: "__Host-agentrail-refresh-requester=" + "a".repeat(64) };
  assert.equal((await routes.POST(new Request(origin, { headers, method: "POST", body: JSON.stringify({ action: "request", wallet }) }))).status, 403);
  assert.equal((await routes.GET(new Request(origin + "?wallet=" + wallet + "&job=latest", { headers }))).status, 404);
  assert.equal((await routes.GET(new Request(origin + "?wallet=0x" + "b".repeat(40), { headers }))).status, 404);
});

test("unknown and duplicate parameters cannot create new expensive quote variants", async () => {
  const { GET } = await import("../app/api/v1/b20/copy-quote/route");
  for (const query of ["noise=1", "wallet=A&wallet=B", "wallet=" + "x".repeat(769)]) {
    const result = await GET(new Request("http://localhost/?" + query));
    assert.equal(result.status, 400);
    assert.equal((await result.json()).code, "invalid-query");
  }
});
