import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { grantErrorText, grantFormBlock, grantNeedText, walletNotConnectedText } from "../lib/copy-trading/copy-guide";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
// The reported state: saved 0.03 allocation and 0.03 per trade, Smart Wallet 0.03 USDC, form 0.03 / 0.03.
const user = { perOrderRaw: BigInt(30000), totalRaw: BigInt(30000), allocationRaw: "30000", tradeLimitRaw: "30000", balanceRaw: "30000", walletConnected: true };

test("the reported state says how much USDC to add, before the click", () => {
  assert.equal(grantFormBlock(user), "Add 0.02 USDC to your Smart Wallet first.");
  assert.equal(grantNeedText(user), "Your Smart Wallet needs 0.05 USDC for this grant: 0.03 allocation plus 0.02 prepaid fee. It holds 0.03 USDC.");
  assert.equal(grantFormBlock({ ...user, balanceRaw: "50000" }), null);
  // The 0.02 / 0.02 form the user saw needs the same 0.05 USDC.
  assert.equal(grantFormBlock({ ...user, perOrderRaw: BigInt(20000), totalRaw: BigInt(20000) }), "Add 0.02 USDC to your Smart Wallet first.");
});

test("each form problem has one plain reason", () => {
  assert.equal(grantFormBlock({ ...user, walletConnected: false }), walletNotConnectedText);
  assert.equal(grantFormBlock({ ...user, allocationRaw: undefined }), "Save your trader and limits in section 1 first.");
  assert.equal(grantFormBlock({ ...user, perOrderRaw: null }), "Enter positive USDC limits with at most six decimals.");
  assert.equal(grantFormBlock({ ...user, perOrderRaw: BigInt(30000), totalRaw: BigInt(20000) }), "The cumulative limit must be at least the per-order limit.");
  assert.equal(grantFormBlock({ ...user, perOrderRaw: BigInt(50000), totalRaw: BigInt(50000), balanceRaw: "900000" }),
    "Limits must match your saved strategy: up to 0.03 USDC per order and 0.03 USDC total.");
  const big = { ...user, allocationRaw: "2000000", tradeLimitRaw: "1000000", perOrderRaw: BigInt(100000), totalRaw: BigInt(2000000), balanceRaw: "9000000" };
  assert.match(grantFormBlock(big) ?? "", /plus the prepaid fee must stay within 2 USDC/);
});

test("failed clicks map to plain reasons and never show raw text", () => {
  const cases: [string, RegExp][] = [
    ["The connected wallet or network changed.", /^Wallet not connected/],
    ["Reconnect the owner wallet on Base.", /^Wallet not connected/],
    ["Stop monitoring and verify the primary owner and the policy owner set first.", /Reload the page/],
    ["Grant preparation requires an available verified worker and a stopped strategy.", /copy worker is not available/],
    ["Fund the Smart Wallet with the saved allocation plus the execution fee before granting.", /^Add USDC to your Smart Wallet first/],
    ["Enter positive USDC limits within the saved strategy and pilot caps of 1 per order and 2 total.", /^Limits must match your saved strategy/],
    ["The transaction did not match the connected wallet and action.", /did not match your wallet and limits/],
    ["Trading is not available in the US.", /not available in the US/],
    ["raw 0xdeadbeef https://example.invalid", /could not prepare this request/],
  ];
  for (const [raw, plain] of cases) {
    const text = grantErrorText(raw);
    assert.match(text, plain, raw);
    assert.doesNotMatch(text, /0x|https?:|—|on-chain/);
  }
});

test("the grant form shows the reason under the button and reveals the review, with handlers unchanged", () => {
  const panel = read("../components/trading-account.tsx");
  assert.match(panel, /<button className="primary" disabled=\{loading \|\| Boolean\(grantBlock\)\}>Review unsigned request<\/button>\n\s+\{action === "grant" && \(grantBlock \?\? grantError\) && <p className="grant-review-error" role="alert">/);
  assert.match(panel, /\{prepared && <div className="account-request" data-action=\{prepared\.action\} ref=\{revealOnMount\}>/);
  assert.match(panel, /\{message && !grantError && <p role="status" className="workspace-message">/);
  assert.match(panel, /function prepare\(event: FormEvent<HTMLFormElement>\) \{\n\s+event\.preventDefault\(\);\n\s+if \(!action\) return;\n\s+run\(async \(\) => setPrepared\(await prepareRequest\(action, input\)\)\);/);
});

test("the trader check no longer sets the strategy to monitoring, and a leftover monitoring strategy is paused before Start", () => {
  const page = read("../components/copy-workspace.tsx");
  const check = page.slice(page.indexOf("function prepareTraderCheck"), page.indexOf("function lifecycle"));
  assert.doesNotMatch(check, /action: "monitor"/);
  assert.match(page, /strategy\.status !== "monitoring" \|\| hasExecution/);
  assert.match(page, /\{ revision, action: "pause" \}/);
  assert.match(page, /This opens when your Smart Wallet holds /);
  assert.match(page, /key=\{account \+ ":" \+ version \+ ":" \+ \(strategy\?\.allocationRaw \?\? ""\) \+ ":" \+ \(strategy\?\.tradeLimitRaw \?\? ""\)\}/);
  const route = read("../app/api/v1/copy/[resource]/route.ts");
  assert.match(route, /data\?\.prepare === true && \(record\.strategy\.status === "draft" \|\| record\.strategy\.status === "paused"\)/);
  // The grant rule itself is unchanged: a monitoring strategy still cannot prepare a grant.
  assert.match(read("../lib/copy-trading/owner-policy.ts"), /if \(!strategy \|\| strategy\.status === "monitoring" \|\|/);
});
