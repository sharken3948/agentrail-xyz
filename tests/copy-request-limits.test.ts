import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryStore, updateRecord } from "../lib/storage/atomic";
import { createAdmission } from "../lib/storage/admission";
import { accountReadTag, copyAdmissionLimits, copyDailyBudgets, copyUserAdmissionLimits } from "../lib/copy-trading/finality";
import { api, CopyRequestError, readRetryDelayMs } from "../lib/copy-trading/browser-api";
import { receiptsChanged } from "../lib/copy-trading/browser-poll";
import { createTradingAccounts } from "../lib/copy-trading/accounts";
import type { createBaseRpc } from "../lib/base/rpc";

async function withFinality<T>(level: string | undefined, run: () => Promise<T> | T) {
  const previous = process.env.AGENTRAIL_FINALITY_LEVEL;
  if (level === undefined) delete process.env.AGENTRAIL_FINALITY_LEVEL; else process.env.AGENTRAIL_FINALITY_LEVEL = level;
  try { return await run(); } finally {
    if (previous === undefined) delete process.env.AGENTRAIL_FINALITY_LEVEL; else process.env.AGENTRAIL_FINALITY_LEVEL = previous;
  }
}

test("copy-user allows 8 concurrent reads per wallet and keeps 30 per minute", async () => {
  assert.deepEqual(copyUserAdmissionLimits, { requestsPerMinute: 30, concurrency: 8, leaseMs: 25_000 });
  let now = 1_000_000;
  const store = createMemoryStore(() => now);
  const admit = createAdmission(store, "copy-user:0xabc", copyUserAdmissionLimits);
  // One page load: about six reads in flight at once.
  const held = await Promise.all(Array.from({ length: 8 }, () => admit()));
  assert.ok(held.every(slot => slot.release));
  assert.deepEqual(await admit(), { retry: 5 });
  for (const slot of held) await slot.release!();
  // The per-minute cap is unchanged: 30 admissions, then a wait.
  for (let i = 0; i < 22; i++) { const slot = await admit(); assert.ok(slot.release); await slot.release!(); }
  const refused = await admit();
  assert.ok(!refused.release && refused.retry > 5);
  now += 60_001;
  assert.ok((await admit()).release);
});

test("copy-account allows 6 concurrent and keeps 18 per minute and the daily budgets", async () => {
  for (const level of ["finalized", "latest"] as const) {
    const limits = copyAdmissionLimits(level);
    assert.deepEqual(limits.account, { requestsPerMinute: 18, requestsPerDay: copyDailyBudgets(level).account, concurrency: 6, leaseMs: 10_000 });
    assert.deepEqual(limits.monitor, { requestsPerMinute: 6, requestsPerDay: copyDailyBudgets(level).monitor, concurrency: 1, leaseMs: 25_000 });
  }
  assert.equal(copyDailyBudgets("latest").account, 7_000);
  const store = createMemoryStore(() => 5_000_000);
  const admit = createAdmission(store, "copy-account", copyAdmissionLimits("latest").account);
  const held = await Promise.all(Array.from({ length: 6 }, () => admit()));
  assert.ok(held.every(slot => slot.release));
  assert.deepEqual(await admit(), { retry: 5 });
  for (const slot of held) await slot.release!();
  for (let i = 0; i < 12; i++) { const slot = await admit(); await slot.release!(); }
  assert.ok(!(await admit()).release, "the 19th admission in a minute is refused");
});

test("Retry-After maps to one bounded wait; long waits are not retried", () => {
  assert.equal(readRetryDelayMs("0"), 0);
  assert.equal(readRetryDelayMs("5"), 5_000);
  assert.equal(readRetryDelayMs("42"), 10_000);
  assert.equal(readRetryDelayMs("60"), 10_000);
  assert.equal(readRetryDelayMs("61"), null);
  assert.equal(readRetryDelayMs("50000"), null);
  for (const bad of [null, "", "abc", "-1", "1.5", "Wed, 21 Oct 2026 07:28:00 GMT"]) assert.equal(readRetryDelayMs(bad), null);
});

async function withFetch<T>(responses: (() => Response)[], run: (calls: RequestInit[]) => Promise<T>) {
  const previous = globalThis.fetch;
  const calls: RequestInit[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    calls.push(init);
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    return next();
  }) as typeof fetch;
  try { return await run(calls); } finally { globalThis.fetch = previous; }
}
const limited = (retry = "0") => () => new Response(JSON.stringify({ error: "Request limit reached. Try again shortly." }),
  { status: 429, headers: { "Retry-After": retry } });
const ok = () => new Response(JSON.stringify({ wallet: "0x1" }), { status: 200 });

test("a read that gets 429 is retried exactly once after Retry-After", async () => {
  await withFetch([limited(), ok], async calls => {
    assert.deepEqual(await api("account?view=summary"), { wallet: "0x1" });
    assert.equal(calls.length, 2);
  });
  // Still limited: the error is shown after one retry, never a loop.
  await withFetch([limited(), limited(), ok], async calls => {
    await assert.rejects(api("account?view=history"), (error: unknown) => error instanceof CopyRequestError && error.status === 429);
    assert.equal(calls.length, 2);
  });
  // Writes and long waits are not retried.
  await withFetch([limited(), ok], async calls => {
    await assert.rejects(api("account", { action: "check-receipts" }), CopyRequestError);
    assert.equal(calls.length, 1);
  });
  await withFetch([limited("3600"), ok], async calls => {
    await assert.rejects(api("strategy"), CopyRequestError);
    assert.equal(calls.length, 1);
  });
  // An abort during the wait stops the retry.
  await withFetch([limited("5"), ok], async calls => {
    const controller = new AbortController();
    const pending = api("strategy", undefined, controller.signal);
    controller.abort(new Error("left the page"));
    await assert.rejects(pending, /left the page/);
    assert.equal(calls.length, 1);
  });
});

test("receiptsChanged reports only a real hash or state change", () => {
  const pending = [{ hash: "0x1", state: "pending" }];
  assert.equal(receiptsChanged(pending, [{ hash: "0x1", state: "pending" }]), false);
  assert.equal(receiptsChanged(pending, [{ hash: "0x1", state: "confirmed" }]), true);
  assert.equal(receiptsChanged(pending, [{ hash: "0x2", state: "pending" }, ...pending]), true);
  assert.equal(receiptsChanged(undefined, []), false);
  assert.equal(receiptsChanged(undefined, pending), true);
});

test("account summary and positions read at latest in latest mode and at safe otherwise", async () => {
  assert.equal(accountReadTag("latest"), "latest");
  assert.equal(accountReadTag("finalized"), "safe");
  const owner = "0x0000000000000000000000000000000000000001", address = "0x0000000000000000000000000000000000000101";
  const store = createMemoryStore();
  await updateRecord(store, "copy-account:v1:" + owner, () => ({ result: undefined, value: { account: { owner, address }, funding: null } }));
  const accounts = createTradingAccounts(store);
  const tags: string[] = [];
  // Records the block tag, then fails, which view() turns into an empty snapshot.
  const rpc = {
    getChainId: async () => 8453,
    getBlock: async ({ blockTag }: { blockTag: string }) => { tags.push(blockTag); throw new Error("stop"); },
  } as unknown as ReturnType<typeof createBaseRpc>;
  for (const [level, tag] of [["latest", "latest"], [undefined, "safe"], ["finalized", "safe"]] as const) {
    tags.length = 0;
    await withFinality(level, async () => {
      assert.equal((await accounts.view(owner, undefined, rpc)).snapshot, null);
      await assert.rejects(accounts.positions(owner, rpc), /stop/);
    });
    assert.deepEqual(tags, [tag, tag], String(level));
  }
});
