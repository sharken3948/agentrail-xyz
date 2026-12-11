import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { copySteps } from "../lib/copy-trading/copy-guide";
import { accountFocus, liveGrantStatus } from "../components/copy-flow";

const strategy = { allocationRaw: "50000", tradeLimitRaw: "50000" };

test("the one-page flow shows the account block for the current step only", () => {
  assert.equal(accountFocus(null), undefined);
  assert.equal(accountFocus(copySteps({ strategy, balanceRaw: "0", grantPending: false, running: false, account: "missing" })), "setup");
  assert.equal(accountFocus(copySteps({ strategy, balanceRaw: "0", grantPending: false, running: false, account: "ready" })), "fund");
  assert.equal(accountFocus(copySteps({ strategy, balanceRaw: "70000", grantState: "missing", grantPending: false, running: false, account: "ready" })), "grant");
  assert.equal(accountFocus(copySteps({ strategy, balanceRaw: "50000", grantState: "confirmed", grantPending: true, running: false, account: "ready" })), "grant");
  assert.equal(accountFocus(copySteps({ strategy, balanceRaw: "50000", grantState: "confirmed", grantPending: false, running: false, account: "ready" })), "live");
  assert.equal(accountFocus(copySteps({ strategy, balanceRaw: "50000", grantState: "confirmed", grantPending: false, running: true, account: "ready" })), "live");
});

test("live status shows grant time left, USDC budget left and full-size orders left", () => {
  const now = 1_800_000_000_000;
  const grant = { state: "confirmed" as const, installed: true, usedRaw: "3448",
    terms: { perOrderRaw: "10000", totalRaw: "20000", expiry: now / 1000 + 3_900, install: true } };
  assert.deepEqual(liveGrantStatus(grant, now), { timeLeft: "1 h 5 min left", budget: "0.016552 of 0.02 USDC budget left", orders: "1 full-size order left at 0.01 USDC each" });
  assert.equal(liveGrantStatus({ ...grant, terms: { ...grant.terms, expiry: now / 1000 - 1 } }, now)?.timeLeft, "expired");
  assert.equal(liveGrantStatus({ ...grant, state: "expired" }, now), null);
  assert.equal(liveGrantStatus(null, now), null);
});

test("the account panel focus is display only: review, request form, follow-up and receipts never depend on it", () => {
  const panel = readFileSync(new URL("../components/trading-account.tsx", import.meta.url), "utf8");
  for (const block of ['{action && <form id="account-request-form"', "{prepared && <div className=\"account-request\"",
    "{(account || details?.receipts?.length || followup) ?", "{view && !account && <button id=\"account-bind\""]) {
    const line = panel.split("\n").find(item => item.includes(block));
    assert(line, block);
    assert.doesNotMatch(line, /show\(/, block);
  }
  // Handlers keep their names and the matchesOwnerRequest check is still in the file.
  assert.match(panel, /matchesOwnerRequest/);
  assert.match(panel, /function sendToWallet|const sendToWallet/);
  // /copy uses the panel's receipt poll, not a second one from the steps.
  const workspace = readFileSync(new URL("../components/copy-workspace.tsx", import.meta.url), "utf8");
  assert.match(workspace, /pollReceipts: view !== "strategy"/);
  assert.doesNotMatch(workspace, /NextStepCard/);
});

test("authorize is its own section and holds the real permission controls, from one panel instance", async () => {
  const { flowOrder } = await import("../components/copy-flow");
  assert.deepEqual(flowOrder(false), { trader: 1, group: 2, start: 3, wallet: 0, authorize: 0 });
  assert.deepEqual(flowOrder(true), { trader: 1, start: 2, group: 3, wallet: 0, authorize: 0 });
  const workspace = readFileSync(new URL("../components/copy-workspace.tsx", import.meta.url), "utf8");
  for (const title of ["2. Smart Wallet and fund", "3. Authorize NVDAc copying", "4. Start copying"]) assert(workspace.includes(title), title);
  // One panel on /copy, inside the group, after both headings.
  assert.equal(workspace.split("<TradingAccountPanel ").length - 1, 2);
  const group = workspace.slice(workspace.indexOf('"copy-card flow-card flow-group"'));
  assert(group.indexOf("flow-wallet-head") < group.indexOf("flow-authorize-head"));
  assert(group.indexOf("flow-authorize-head") < group.indexOf("<TradingAccountPanel "));

  const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
  const order = (selector: string, scope = ".flow-group") => {
    const rule = css.split("\n").find(line => line.split("{")[0].split(",").map(part => part.trim()).includes(`${scope} > ${selector}`));
    assert(rule, selector);
    return Number(/order: (\d+)/.exec(rule)![1]);
  };
  // Before live: wallet heading, balances, fund and withdraw; then the authorize heading, permission, grant and revoke forms.
  assert(order(".flow-wallet-head") < order(".copy-metrics") && order(".account-transfer") < order(".flow-authorize-head"));
  assert(order('[data-action]') < order(".flow-authorize-head"));
  assert(order(".flow-authorize-head") < order("#copy-permission") && order("#copy-permission") < order('[data-action="grant"]'));
  assert(order('[data-action="revoke-grant"]') < order(".activity-heading"));
  // Live: grant first, then the wallet.
  assert(order("#copy-permission", ".flow-group.is-live") < order(".flow-wallet-head"));

  const panel = readFileSync(new URL("../components/trading-account.tsx", import.meta.url), "utf8");
  assert.match(panel, /fund: \["metrics", "fund", "permission"\]/);
  // An active grant hides only the Authorize button on /copy; the deep-link effect still uses controls.showGrant.
  assert.match(panel, /const compactActive = Boolean\(only\) && permissions\?\.grant\?\.state === "confirmed" && !grantExpired;/);
  assert.match(panel, /if \(controls\.showGrant && !wallet\.usBlocked\) \{ choose\("grant"\)/);
  assert.match(panel, /Copy grant active, expires/);
  for (const marker of ['data-action={action}', 'data-action={prepared.action}', 'data-action={followup.action}']) assert(panel.includes(marker), marker);
});

test("after Stop the flow starts again at section 1 and a Wallet and grant card keeps Withdraw, Revoke and Renew", async () => {
  const { flowOrder, activeGrantLine } = await import("../components/copy-flow");
  const order = flowOrder(false, true);
  assert(order.trader < order.wallet && order.wallet < order.authorize && order.authorize < order.start && order.start < order.group);
  const terms = { perOrderRaw: "10000", totalRaw: "50000", expiry: Date.UTC(2026, 11, 11, 19, 35) / 1000, install: true };
  assert.equal(activeGrantLine({ state: "confirmed", installed: true, terms }),
    "Copy grant active, expires 2026-12-11 19:35 UTC · 0.01 USDC per order · 0.05 USDC total");
  assert.equal(activeGrantLine({ state: "expired", installed: true, terms }), null);

  const panel = readFileSync(new URL("../components/trading-account.tsx", import.meta.url), "utf8");
  // The wallet card after Stop shows balances, Fund, Withdraw, the permission block (Revoke or Renew) and Advanced.
  assert.match(panel, /stopped: \["metrics", "fund", "withdraw", "permission", "advanced"\]/);
  const workspace = readFileSync(new URL("../components/copy-workspace.tsx", import.meta.url), "utf8");
  assert.match(workspace, /const stoppedMode = saveDone && strategy\?\.status === "stopped" && !hasExecution;/);
  assert.match(workspace, /const strategyCollapsed = saveDone && !editingStrategy && !stoppedMode;/);
  assert.match(workspace, /const focus = stoppedMode \? "stopped" : accountFocus\(steps\);/);
  assert.match(workspace, /Your Smart Wallet funds and the onchain grant were not changed\./);
  // Still one panel on /copy.
  assert.equal(workspace.split("<TradingAccountPanel ").length - 1, 2);
});

test("Start explains itself: progress, plain failure reasons, a blocked untracked trader and the live status", async () => {
  const guide = await import("../lib/copy-trading/copy-guide");
  const codes = ["source-unchecked", "worker-capacity-full", "worker-unavailable", "strategy-changed", "fund-or-grant-pending", "grant-unpaid", "start-conflict"];
  const texts = [...codes.map(code => guide.startErrorText(409, code)), guide.startErrorText(451), guide.startErrorText(429), guide.startErrorText(401), guide.startErrorText(503),
    ...(["catching-up", "identity-changed", "gap", null] as const).map(status => guide.sourceBlockText(status)!)];
  for (const text of texts) {
    assert(text && text.length > 20, text);
    assert.doesNotMatch(text, /0x[0-9a-f]|https?:|—|on-chain/i, text);
  }
  // source-unchecked deliberately reuses the untracked-trader text; every other reason is distinct.
  assert.equal(new Set(texts).size, texts.length - 1);
  assert.equal(guide.sourceBlockText("checked"), null);
  assert.equal(guide.sourceBlockText(undefined), null);
  assert.match(guide.startErrorText(409, "source-unchecked"), /has not checked this trader yet/);
  assert.equal(guide.liveWatchText(true, "0xb7ee…9772", Date.UTC(2026, 11, 11, 19, 45)),
    "Copy worker running. Watching trader 0xb7ee…9772 for NVDAc trades until 2026-12-11 19:45 UTC. Copies happen only for NVDAc trades on an accepted Aerodrome pool.");

  const route = readFileSync(new URL("../app/api/v1/copy/[resource]/route.ts", import.meta.url), "utf8");
  // Every Start refusal carries a code the page maps to a plain reason; the server texts are unchanged.
  for (const code of codes.filter(code => code !== "worker-capacity-full")) assert(route.includes(`"${code}")`), code);
  assert.match(route, /return startFail\(409, "Check source activity before starting Copy Trading\.", "source-unchecked"\)/);
  assert.match(route, /sourceStatus: source\?\.status \?\? null/);

  const workspace = readFileSync(new URL("../components/copy-workspace.tsx", import.meta.url), "utf8");
  assert.match(workspace, /\{starting \? "Starting…" : "Start NVDAc copying"\}/);
  assert.match(workspace, /<p id="start-error" className="copy-error" role="alert">\{startError\}<\/p>/);
  assert.match(workspace, /liveStatusRef\.current\?\.scrollIntoView/);
  // Stop strategy is hidden while the strategy is only a draft.
  assert.match(workspace, /!hasExecution && !active\?\.workerReady && strategy\.status !== "stopped" && strategy\.status !== "draft" && <button className="copy-secondary" disabled=\{busy\} onClick=\{\(\) => lifecycle\("stop"\)\}>Stop strategy/);
});
