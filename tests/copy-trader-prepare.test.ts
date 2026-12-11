import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createMemoryStore } from "../lib/storage/atomic";
import { prepareLimits, prepareTrader, scanOutcome } from "../lib/copy-trading/trader-prepare";
import { prepareBlocksTrader, prepareText, prepareReadyNote, type PrepareState } from "../lib/copy-trading/copy-guide";
import type { Monitor } from "../lib/copy-trading/monitor";

const wallet = "0xb7ee3ec90520b34099e9b015640a97180c339772";
const checked: Monitor = { agentId: "29501", from: 1, through: 10_000, blockHash: "0x" + "11".repeat(32) as `0x${string}`, checkedAt: 0, status: "checked", trades: [], positions: null };
const base = (scan: () => Promise<{ status: string; monitor?: Monitor | null }>, now = 1_800_000_000_000) =>
  ({ listed: true, nvdaTrades: 3, current: null, scan, now });
const counted = (result: { status: string; monitor?: Monitor | null } | Error) => {
  const calls = { n: 0 };
  return { calls, scan: async () => { calls.n++; if (result instanceof Error) throw result; return result; } };
};

test("ready: one scan, and an existing checked record is reused without scanning", async () => {
  const store = createMemoryStore();
  const ok = counted({ status: "checked", monitor: checked });
  assert.deepEqual(await prepareTrader(store, wallet, base(ok.scan)), { code: "ready", monitor: checked });
  assert.equal(ok.calls.n, 1);
  const again = counted({ status: "checked", monitor: checked });
  assert.equal((await prepareTrader(store, wallet, { ...base(again.scan), current: checked })).code, "ready");
  assert.equal(again.calls.n, 0);
});

for (const [status, code, cooldown] of [["too-dense", "too-dense", prepareLimits.failureMs], ["incomplete", "incomplete", prepareLimits.failureMs],
  ["identity-changed", "identity-changed", prepareLimits.failureMs], ["different-identity", "identity-changed", prepareLimits.failureMs],
  ["gap", "gap", prepareLimits.failureMs], ["rate-limited", "busy", prepareLimits.transientMs], ["unavailable", "unavailable", prepareLimits.transientMs]] as const) {
  test(`${status}: plain reason, cooldown, and no second scan inside it`, async () => {
    const store = createMemoryStore(), now = 1_800_000_000_000;
    const first = counted({ status });
    assert.deepEqual(await prepareTrader(store, wallet, base(first.scan, now)), { code, retryAt: now + cooldown });
    const second = counted({ status: "checked", monitor: checked });
    const cached = await prepareTrader(store, wallet, base(second.scan, now + cooldown - 1));
    assert.deepEqual(cached, { code, retryAt: now + cooldown, cached: true });
    assert.equal(second.calls.n, 0);
    // After the cooldown one new scan is allowed.
    assert.equal((await prepareTrader(store, wallet, base(second.scan, now + cooldown))).code, "ready");
    assert.equal(second.calls.n, 1);
  });
}

test("no NVDAc trades on record and unlisted wallets never scan", async () => {
  const store = createMemoryStore();
  const never = counted({ status: "checked", monitor: checked });
  assert.deepEqual(await prepareTrader(store, wallet, { ...base(never.scan), nvdaTrades: 0 }), { code: "no-nvda-trades" });
  assert.deepEqual(await prepareTrader(store, wallet, { ...base(never.scan), listed: false }), { code: "not-listed" });
  assert.equal(never.calls.n, 0);
});

test("one check per trader at a time, and a scan failure becomes a short cooldown", async () => {
  const store = createMemoryStore(), now = 1_800_000_000_000;
  let release!: () => void;
  const slow = { n: 0, scan: () => { slow.n++; return new Promise<{ status: string; monitor?: Monitor }>(done => { release = () => done({ status: "checked", monitor: checked }); }); } };
  const running = prepareTrader(store, wallet, base(slow.scan, now));
  await new Promise(r => setTimeout(r, 10));
  const other = counted({ status: "checked", monitor: checked });
  assert.deepEqual(await prepareTrader(store, wallet, base(other.scan, now + 1000)), { code: "check-in-progress", retryAt: now + prepareLimits.checkingMs });
  assert.equal(other.calls.n, 0);
  release();
  assert.equal((await running).code, "ready");
  assert.equal(slow.n, 1);

  const failing = counted(new Error("boom"));
  const failed = await prepareTrader(createMemoryStore(), wallet, base(failing.scan, now));
  assert.deepEqual(failed, { code: "failed", retryAt: now + prepareLimits.transientMs });
});

test("the daily cap stops new scans across traders without blaming the trader", async () => {
  const store = createMemoryStore(), now = Date.UTC(2026, 11, 11, 20);
  for (let i = 0; i < prepareLimits.perDay; i++) {
    const w = "0x" + i.toString(16).padStart(40, "0");
    assert.equal((await prepareTrader(store, w, base(async () => ({ status: "too-dense" }), now))).code, "too-dense");
  }
  const blocked = counted({ status: "checked", monitor: checked });
  assert.deepEqual(await prepareTrader(store, wallet, base(blocked.scan, now)), { code: "daily-limit", retryAt: Date.UTC(2026, 11, 12) });
  assert.equal(blocked.calls.n, 0);
  // The lease was released: the next day the same trader can be checked at once.
  assert.equal((await prepareTrader(store, wallet, base(blocked.scan, Date.UTC(2026, 11, 12, 0, 1)))).code, "ready");
});

test("scan statuses map to prepare outcomes, and every UI text is plain", () => {
  assert.equal(scanOutcome("checked"), "ready");
  assert.equal(scanOutcome("catching-up"), "unavailable");
  assert.equal(scanOutcome("something-new"), "failed");
  const states: PrepareState[] = ["checking", "ready", "no-nvda-trades", "not-listed", "too-dense", "incomplete", "identity-changed", "gap", "busy", "unavailable", "check-in-progress", "daily-limit", "failed"];
  for (const state of states) {
    const text = prepareText(state, Date.UTC(2026, 11, 11, 21, 5));
    assert(text.length > 20, state);
    assert.doesNotMatch(text, /0x[0-9a-f]|https?:|—|on-chain/i, state);
  }
  assert.equal(prepareText("ready"), "Ready. " + prepareReadyNote);
  assert.equal(prepareReadyNote, "Ready means Agentrail can watch this trader. A copy happens only if the trader trades NVDAc on an accepted Aerodrome pool during your grant.");
  assert.match(prepareText("busy", Date.UTC(2026, 11, 11, 21, 5)), /after 21:05 UTC/);
  assert(prepareBlocksTrader("too-dense") && prepareBlocksTrader("no-nvda-trades") && !prepareBlocksTrader("busy") && !prepareBlocksTrader("incomplete"));
});

test("the prepare route only serves listed traders and reuses the existing monitor path", () => {
  const route = readFileSync(new URL("../app/api/v1/copy/[resource]/route.ts", import.meta.url), "utf8");
  assert.match(route, /if \(data\?\.prepare === true\)/);
  assert.match(route, /const listed = Boolean\(snapshot\?\.length\) \|\| isDemoAgent\(target\);/);
  assert.match(route, /scan: \(\) => refreshCopySource\(target, id, current\)/);
  // The prepare branch runs after the existing rule: the saved strategy must be monitoring this exact trader.
  assert(route.indexOf("record.strategy.status !== \"monitoring\"") < route.indexOf("data?.prepare === true"));
  const page = readFileSync(new URL("../components/copy-workspace.tsx", import.meta.url), "utf8");
  assert.match(page, /if \(!needsCheck \|\| !strategy \|\| stoppedMode \|\| busy \|\| prepareTried\.current\.has\(strategy\.trader\)\) return;/);
  assert.match(page, /\{ wallet: target\.trader, prepare: true \}/);
});
