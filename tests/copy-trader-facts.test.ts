import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { betaLimits, capacityFullNotice, copyScopeNotice, demoAgentNotice, prepaidFeeText } from "../lib/copy-trading/copy-guide";
import { factsFromTrades, monitorFacts, snapshotFacts } from "../lib/copy-trading/trader-facts";

const hash = (n: number) => "0x" + n.toString(16).padStart(64, "0");

test("trader facts come only from recorded trades and realized PnL needs a proven matched sale", () => {
  const performance = { realized: 1_250_000, pricedSales: 1, trades: [
    { symbol: "AAPLc", usdc: 3_000_000, block: 100, hash: hash(1) },
    { symbol: "NVDAc", usdc: 1_000_000, block: 300, hash: hash(2) },
    { symbol: "NVDAc", usdc: 7_400_000, block: 200, hash: hash(3) },
  ] };
  assert.deepEqual(snapshotFacts(performance), { trades: 3, nvdaTrades: 2, lastNvda: { block: 300, hash: hash(2) }, typicalUsdcRaw: "3000000", realizedRaw: "1250000" });
  // No proven cost basis: n/a, even if a number is present.
  assert.equal(snapshotFacts({ ...performance, pricedSales: 0 }).realizedRaw, null);
  assert.equal(snapshotFacts({ ...performance, realized: null }).realizedRaw, null);
  // A trader without NVDAc trades has no last NVDAc trade.
  assert.equal(factsFromTrades([{ symbol: "ANTc", usdcRaw: "5", block: 1, hash: hash(4) }]).lastNvda, null);
  // Even count: median of the two middle sizes. Empty record: n/a.
  assert.equal(factsFromTrades([1, 2, 3, 10].map((usdc, i) => ({ symbol: "NVDAc", usdcRaw: String(usdc), block: i, hash: hash(i) }))).typicalUsdcRaw, "2");
  assert.equal(factsFromTrades([]).typicalUsdcRaw, null);
  // Monitor trades carry timestamps and never a realized PnL.
  const live = monitorFacts({ trades: [{ hash: hash(9), logIndex: 1, block: 500, timestamp: 1_796_980_622, side: "BUY", token: "0x", symbol: "NVDAc", usdcRaw: "10000", assetRaw: "7865" }] });
  assert.deepEqual(live.lastNvda, { block: 500, hash: hash(9), timestamp: 1_796_980_622 });
  assert.equal(live.realizedRaw, null);
});

test("the prepaid fee text shows the exact fee and equal limits give the lowest fee", () => {
  assert.equal(prepaidFeeText("50000", "50000"), "Prepaid execution fee for these limits: 0.02 USDC, paid when you authorize and not refunded if no trade happens.");
  assert.match(prepaidFeeText("50000", "10000") ?? "", /: 0\.1 USDC,/);
  assert.match(prepaidFeeText("2000000", "1000000") ?? "", /: 0\.04 USDC,/);
});

test("beta and scope texts state the real limits in plain English", () => {
  const texts = [copyScopeNotice, demoAgentNotice, capacityFullNotice, ...betaLimits].join(" ");
  assert.match(texts, /2 USDC per grant/);
  assert.match(texts, /1 USDC per order/);
  assert.match(texts, /not refunded/);
  assert.match(texts, /Not investment advice/);
  assert.match(texts, /Not available in the US/);
  assert.match(copyScopeNotice, /accepted Aerodrome Slipstream pool/);
  assert.match(capacityFullNotice, /^All copy slots are in use\. Try again when a grant expires\.$/);
  // No em dashes, no hyphenated on-chain, and no 10 USD anywhere in the pages that changed.
  const pages = ["components/beta-notice.tsx", "components/trader-facts.tsx", "components/trader-cards.tsx", "app/traders/page.tsx",
    "app/traders/[wallet]/page.tsx", "components/copy-workspace.tsx", "lib/copy-trading/copy-guide.ts"]
    .map(path => readFileSync(new URL("../" + path, import.meta.url), "utf8")).join("\n") + texts;
  assert.doesNotMatch(texts, /—/);
  assert.doesNotMatch(pages, /10 USD\b|\$10\b/);
  assert.doesNotMatch(texts, /on-chain/i);
});

test("Portfolio and Activity are out of the menu but their routes stay", () => {
  const shell = readFileSync(new URL("../components/shell.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(shell, /\["\/copy\/portfolio"|\["\/copy\/activity"/);
  const views = readFileSync(new URL("../app/copy/[view]/page.tsx", import.meta.url), "utf8");
  assert.match(views, /portfolio/);
  assert.match(views, /activity/);
  assert(readFileSync(new URL("../app/wallets/page.tsx", import.meta.url), "utf8").length > 0);
});

test("/copy and Wallet & Account link to the copies list without new reads", () => {
  const workspace = readFileSync(new URL("../components/copy-workspace.tsx", import.meta.url), "utf8");
  assert.equal(workspace.match(/<Link className="text-link view-copies" href="\/copy\/activity">View your copies/g)?.length, 2);
});
