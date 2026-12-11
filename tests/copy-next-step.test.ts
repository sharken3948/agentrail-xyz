import test from "node:test";
import assert from "node:assert/strict";
import { copySteps, nextStepTarget, savedLimitsText, startBlockedReason, stepAccountState } from "../lib/copy-trading/copy-guide";

const strategy = { allocationRaw: "50000", tradeLimitRaw: "10000" };
const owner = "0x1111111111111111111111111111111111111111";

test("the Smart Wallet step reads the account summary and never blocks on an unreadable snapshot", () => {
  assert.equal(stepAccountState({ account: null, snapshot: null }), "missing");
  assert.equal(stepAccountState({ account: { address: owner }, snapshot: { state: "setup-required" } }), "setup-required");
  assert.equal(stepAccountState({ account: { address: owner }, snapshot: { state: "owner-only" } }), "ready");
  assert.equal(stepAccountState({ account: { address: owner }, snapshot: { state: "additional-owners" } }), "ready");
  assert.equal(stepAccountState({ account: { address: owner }, snapshot: null }), "unknown");
  // Unknown counts as done so a failed Base read cannot hide Fund or Start.
  const unknown = copySteps({ strategy, balanceRaw: "0", grantPending: false, running: false, account: "unknown" });
  assert.equal(unknown.find(step => step.key === "create")?.state, "done");
});

test("Create your Smart Wallet sits between Save and Fund and gates Start", () => {
  const steps = copySteps({ strategy, balanceRaw: "0", grantPending: false, running: false, account: "missing" });
  assert.deepEqual(steps.map(step => step.key), ["save", "create", "fund", "authorize", "finalize", "start"]);
  assert.deepEqual(steps.map(step => step.state), ["done", "current", "todo", "todo", "todo", "todo"]);
  assert.equal(steps[1].label, "Create your Smart Wallet");
  assert.equal(startBlockedReason(steps), "Create your Smart Wallet first.");
  // Without a saved strategy, Save stays first even with no Smart Wallet.
  assert.equal(copySteps({ strategy: null, grantPending: false, running: false, account: "missing" }).find(step => step.state === "current")?.key, "save");
  // A running strategy marks every step done, whatever the reads say.
  assert(copySteps({ strategy, balanceRaw: "0", grantPending: true, running: true, account: "missing" }).every(step => step.state === "done"));
});

test("deep links accept only setup, fund and grant, and the saved limits text uses exact USDC", () => {
  assert.equal(nextStepTarget("?next=setup"), "setup");
  assert.equal(nextStepTarget("?next=fund"), "fund");
  assert.equal(nextStepTarget("?x=1&next=grant"), "grant");
  for (const search of ["", "?next=", "?next=revoke", "?next=GRANT", "?next=start"]) assert.equal(nextStepTarget(search), null);
  assert.equal(savedLimitsText("50000", "10000"), "Saved strategy: 0.05 USDC allocation, 0.01 USDC per trade.");
  assert.equal(savedLimitsText(undefined, "10000"), null);
  assert.doesNotMatch(savedLimitsText("50000", "10000") ?? "", /—/);
});

test("the Fund step shows have, needed and add amounts from the balance already read", () => {
  const short = copySteps({ strategy: { allocationRaw: "50000", tradeLimitRaw: "50000" }, balanceRaw: "30000", grantPending: false, running: false, account: "ready" });
  assert.equal(short.find(step => step.key === "fund")?.detail,
    "You have 0.03 USDC. Needed 0.07 USDC. Add 0.04 USDC. Needed covers the allocation plus the prepaid execution fee.");
  // After the grant the fee is gone: only the allocation is needed.
  const granted = copySteps({ strategy: { allocationRaw: "50000", tradeLimitRaw: "50000" }, balanceRaw: "0", grantState: "confirmed", grantPending: false, running: false, account: "ready" });
  assert.equal(granted.find(step => step.key === "fund")?.detail, "You have 0 USDC. Needed 0.05 USDC. Add 0.05 USDC.");
  assert.equal(copySteps({ strategy: null, grantPending: false, running: false }).find(step => step.key === "fund")?.detail, undefined);
});
