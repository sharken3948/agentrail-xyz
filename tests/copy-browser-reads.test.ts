import assert from "node:assert/strict";
import test from "node:test";
import { createCopyReads } from "../lib/copy-trading/browser-reads";

test("owner-scoped display reads coalesce and expire without caching permissions", async () => {
  let time = 0;
  const calls: string[] = [];
  async function request<T>(resource: string, _data?: object, _signal?: AbortSignal, owner?: string) {
    calls.push(resource);
    return { wallet: owner, revision: calls.length } as T;
  }
  const reads = createCopyReads("owner", request, () => time);
  const first = reads.read("strategy");
  assert.equal(reads.read("strategy"), first);
  await first;
  await reads.read("strategy");
  assert.deepEqual(calls, ["strategy"]);
  time = 30_000;
  assert.equal(reads.fresh("strategy"), undefined);
  await reads.read("strategy");
  await reads.read("account?view=details");
  await reads.read("account?view=details");
  assert.equal(reads.fresh("account?view=details"), undefined);
  assert.deepEqual(calls, ["strategy", "strategy", "account?view=details", "account?view=details"]);

  const other = createCopyReads("other", request, () => time);
  assert.equal(other.fresh("strategy"), undefined);
  assert.equal((await other.read("strategy")).wallet, "other");
  assert.equal(reads.fresh("strategy")?.wallet, "owner");
});

test("a wrong-owner response or an outdated read cannot populate the cached view", async () => {
  const wrongOwner = createCopyReads("owner", async <T>() => ({ wallet: "other" }) as T);
  await assert.rejects(wrongOwner.read("activity"), /did not match/);
  assert.equal(wrongOwner.fresh("activity"), undefined);

  let resolve: (value: { wallet: string; revision: number }) => void = () => {};
  const pending = new Promise<{ wallet: string; revision: number }>(done => { resolve = done; });
  const reads = createCopyReads("owner", async <T>() => await pending as T);
  const stale = reads.read("strategy");
  const current = { wallet: "owner", revision: 2 };
  reads.remember("strategy", current);
  resolve({ wallet: "owner", revision: 1 });
  assert.deepEqual(await stale, current);
  assert.deepEqual(reads.fresh("strategy"), current);
  reads.invalidate("strategy");
  assert.equal(reads.fresh("strategy"), undefined);
});
