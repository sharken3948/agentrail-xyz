import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { numberToHex, type Address } from "viem";
import { deployedCopyPolicy } from "../lib/b20/copy-release";
import type { createBaseRpc } from "../lib/base/rpc";
import { copyAdmissionLimits, copyCycleMs, copyDailyBudgets, finalityLevel, minCycleMs, monitorReuseMs, settledTag, sourceTradeStillConfirmed } from "../lib/copy-trading/finality";
import { createAdmission } from "../lib/storage/admission";
import { createMemoryStore } from "../lib/storage/atomic";
import { reconcileCopyReceipt } from "../lib/copy-trading/receipts";
import { copySteps, startBlockedReason, waitTexts } from "../lib/copy-trading/copy-guide";

type Rpc = ReturnType<typeof createBaseRpc>;
async function withFinality<T>(level: string | undefined, run: () => Promise<T> | T) {
  const previous = process.env.AGENTRAIL_FINALITY_LEVEL;
  if (level === undefined) delete process.env.AGENTRAIL_FINALITY_LEVEL; else process.env.AGENTRAIL_FINALITY_LEVEL = level;
  try { return await run(); } finally {
    if (previous === undefined) delete process.env.AGENTRAIL_FINALITY_LEVEL; else process.env.AGENTRAIL_FINALITY_LEVEL = previous;
  }
}

test("AGENTRAIL_FINALITY_LEVEL defaults to finalized and only an exact latest enables instant mode", async () => {
  assert.equal(finalityLevel(undefined), "finalized");
  assert.equal(finalityLevel(""), "finalized");
  assert.equal(finalityLevel("safe"), "finalized");
  assert.equal(finalityLevel("fast"), "finalized");
  assert.equal(finalityLevel(" Latest "), "latest");
  await withFinality(undefined, () => assert.equal(settledTag(), "finalized"));
  await withFinality("latest", () => assert.equal(settledTag(), "latest"));
  await withFinality("unknown", () => assert.equal(settledTag(), "finalized"));
});

test("worker cycle, scan reuse and daily budgets keep finalized values and shorten only in latest mode", () => {
  assert.equal(copyCycleMs("finalized", undefined), 120_000);
  assert.equal(copyCycleMs("latest", undefined), 20_000);
  assert.equal(copyCycleMs("latest", "15000"), 15_000);
  // Finalized cycles cannot go below 120 s, the cycle its daily budgets are sized for.
  assert.equal(copyCycleMs("finalized", "30000"), 120_000);
  assert.equal(copyCycleMs("finalized", "300000"), 300_000);
  // Out-of-range or malformed overrides fall back to the level default.
  for (const bad of ["1000", "14999", "900001", "20s", "-20000", "2e4.5"]) assert.equal(copyCycleMs("latest", bad), 20_000);
  assert.equal(monitorReuseMs(120_000), 60_000);
  assert.equal(monitorReuseMs(20_000), 10_000);
  // 720 cycles of 120 s + 10% + the web share (96 scans, 300 account reads).
  assert.deepEqual(copyDailyBudgets("finalized"), { monitor: 888, account: 1_092 });
  // 5,760 cycles of 15 s + 10% + web share, never below the earlier latest values.
  assert.deepEqual(copyDailyBudgets("latest"), { monitor: 6_432, account: 7_000 });
});

const trade = { hash: numberToHex(7, { size: 32 }), block: 100, logIndex: 4 };
function receiptRpc(over: Partial<{ status: string; block: bigint; blockHash: string; canonical: string; logIndex: number; removed: boolean; missing: boolean }> = {}) {
  const hash = numberToHex(100, { size: 32 });
  const o = { status: "success", block: BigInt(100), blockHash: hash, canonical: hash, logIndex: 4, removed: false, missing: false, ...over };
  return {
    getTransactionReceipt: async () => { if (o.missing) throw new Error("not found"); return { status: o.status, blockNumber: o.block, blockHash: o.blockHash,
      logs: [{ logIndex: o.logIndex, removed: o.removed, blockHash: o.blockHash }] }; },
    getBlock: async () => ({ hash: o.canonical }),
  } as unknown as Rpc;
}

test("latest mode re-verifies the source trade receipt, block, canonical hash and swap log before executing", async () => {
  assert.equal(await sourceTradeStillConfirmed(receiptRpc(), trade), true);
  assert.equal(await sourceTradeStillConfirmed(receiptRpc({ missing: true }), trade), false);
  assert.equal(await sourceTradeStillConfirmed(receiptRpc({ status: "reverted" }), trade), false);
  assert.equal(await sourceTradeStillConfirmed(receiptRpc({ block: BigInt(101) }), trade), false);
  assert.equal(await sourceTradeStillConfirmed(receiptRpc({ canonical: numberToHex(9, { size: 32 }) }), trade), false);
  assert.equal(await sourceTradeStillConfirmed(receiptRpc({ logIndex: 5 }), trade), false);
  assert.equal(await sourceTradeStillConfirmed(receiptRpc({ removed: true }), trade), false);
});

test("copy order receipts wait for finality by default and settle at the latest block in latest mode", async () => {
  const executor = deployedCopyPolicy.executor, policy = deployedCopyPolicy.address;
  const hash = numberToHex(55, { size: 32 }), blockHash = numberToHex(100, { size: 32 });
  const order = { hash, sender: executor, target: policy, calldata: "0x1234" as const, account: "0x0000000000000000000000000000000000002000" as Address,
    pool: "0x853F5f1B92b16714Fe6CDA67CAad0856B83C7ab9" as Address, token: deployedCopyPolicy.token.address, side: "BUY" as const,
    maximumIn: BigInt(10_000), minimumOut: BigInt(70) };
  const rpc = {
    getChainId: async () => 8453,
    getTransaction: async () => ({ hash, to: policy, from: executor, input: "0x1234", value: BigInt(0), blockHash, blockNumber: BigInt(100) }),
    // The receipt is in block 100: finalized is still 99, latest is 101. The copy transaction reverted.
    getTransactionReceipt: async () => ({ transactionHash: hash, blockHash, blockNumber: BigInt(100), from: executor, to: policy, status: "reverted", logs: [] }),
    getBlock: async ({ blockTag }: { blockTag?: string; blockNumber?: bigint }) =>
      blockTag === "finalized" ? { number: BigInt(99) } : blockTag === "latest" ? { number: BigInt(101) } : { hash: blockHash },
  } as unknown as Rpc;
  await withFinality(undefined, async () => assert.deepEqual(await reconcileCopyReceipt(rpc, order), { status: "pending" }));
  await withFinality("latest", async () => assert.deepEqual(await reconcileCopyReceipt(rpc, order), { status: "failed" }));
});

test("wait texts and the Start gate follow the finality level and a pending grant receipt keeps Start closed", () => {
  const strategy = { allocationRaw: "50000", tradeLimitRaw: "50000" };
  const base = { strategy, balanceRaw: "55000", running: false };
  for (const level of ["finalized", "latest"] as const) {
    // Grant readable as confirmed while its receipt is still pending: the server would refuse Start, so the web does too.
    const waiting = copySteps({ ...base, grantState: "confirmed", grantPending: true, finalityLevel: level });
    assert.equal(startBlockedReason(waiting, level), waitTexts(level).start);
    assert.equal(waiting.find(step => step.key === "finalize")?.state, "current");
    assert.equal(startBlockedReason(copySteps({ ...base, grantState: "confirmed", grantPending: false, finalityLevel: level }), level), null);
  }
  const latestTexts = Object.values(waitTexts("latest")).join(" ");
  assert.doesNotMatch(latestTexts, /15 minutes|finality|finaliz/i);
  const steps = copySteps({ ...base, grantState: "expired", grantPending: true, finalityLevel: "latest" });
  assert.equal(steps.find(step => step.key === "finalize")?.label, "Confirming on Base, a few seconds");
  assert.equal(startBlockedReason(steps, "latest"), "Wait for the grant transaction to confirm.");
  // Once copying runs, the wait step reads as done in both modes, even if the grant receipt still shows pending.
  const runningLatest = copySteps({ ...base, running: true, grantState: "confirmed", grantPending: true, finalityLevel: "latest" });
  assert.deepEqual(runningLatest.find(step => step.key === "finalize"), { key: "finalize", label: "Grant confirmed onchain", detail: undefined, state: "done" });
  assert.equal(copySteps({ ...base, running: true, grantState: "confirmed", grantPending: false }).find(step => step.key === "finalize")?.label, "Grant finalized onchain");
  assert.equal(startBlockedReason(copySteps({ ...base, grantState: "expired", grantPending: true })), "Wait for the grant to finalize, about 15 minutes.");
  // Wallet & Account grant line, Stop message and registration texts: neutral in latest mode, unchanged in finalized mode.
  assert.equal(waitTexts("latest").grant, "Copy grant");
  assert.equal(waitTexts("latest").stopped, "New orders stopped. Previously submitted transactions may still complete.");
  assert.equal(waitTexts("latest").registration, "Registration verified. Check again after the first B20 trade confirms.");
  assert.equal(waitTexts().grant, "Finalized copy grant");
  assert.equal(waitTexts().stopped, "New orders stopped. Previously submitted transactions can still finalize.");
  assert.equal(waitTexts().registration, "Registration verified. Check again after the first B20 trade finalizes.");
  assert.match(waitTexts().invalidRegistration, /finalized Base block/);
  // The copy pages take these texts from waitTexts() instead of hardcoding finality wording.
  for (const file of ["components/copy-workspace.tsx", "components/trading-account.tsx", "app/api/v1/copy/[resource]/route.ts"]) {
    const source = fs.readFileSync(new URL("../" + file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /Finalized copy grant|can still finalize|first B20 trade finalizes|"Awaiting finality"|Use the finalized Base block/, file);
  }
});

test("the shared copy-monitor and copy-account budgets let the worker run a whole day at its shortest cycle", async () => {
  for (const level of ["finalized", "latest"] as const) {
    const day = 86_400_000, cycle = minCycleMs(level);
    // Start just after midnight UTC so the whole simulated day uses one daily counter.
    let now = Math.ceil(Date.now() / day) * day + 1_000;
    const store = createMemoryStore(() => now);
    const limits = copyAdmissionLimits(level);
    const monitor = createAdmission(store, "copy-monitor", limits.monitor);
    const account = createAdmission(store, "copy-account", limits.account);
    let refused = 0;
    // One source scan and one account review per cycle, as managedOwnerCycle and runPilotCopy use them.
    for (let at = 0; at + cycle < day; at += cycle) {
      now = Math.ceil(Date.now() / day) * day + 1_000 + at;
      for (const admit of [monitor, account]) {
        const slot = await admit();
        if (slot.release) await slot.release(); else refused++;
      }
    }
    assert.equal(refused, 0, level + " budgets must cover a full day of cycles");
    // The previous finalized limit of 96 scans would have stopped scanning after about 3.2 hours.
    assert.ok(limits.monitor.requestsPerDay > 96 * 7);
  }
  // Web and worker build the limits from the same function: identical for the same level.
  assert.deepEqual(copyAdmissionLimits("finalized"), copyAdmissionLimits("finalized"));
  await withFinality("latest", () => assert.deepEqual(copyAdmissionLimits(), copyAdmissionLimits("latest")));
  await withFinality(undefined, () => assert.deepEqual(copyAdmissionLimits(), copyAdmissionLimits("finalized")));
});
