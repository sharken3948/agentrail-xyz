import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { traderDirectory } from "../lib/copy-trading/traders";
import { copyableTrader, hiddenTradersLine, notCopyableNotice, nvdaTradesOnRecord } from "../lib/copy-trading/copyable";
import { demoAgent } from "../lib/copy-trading/copy-guide";

const short = (wallet: string) => wallet.slice(0, 8) + "…" + wallet.slice(-4);

test("copying is offered only for traders with at least one NVDAc trade on record", () => {
  const hidden = traderDirectory.traders.filter(trader => !copyableTrader(trader.wallet)).map(trader => short(trader.wallet)).sort();
  assert.deepEqual(hidden, ["0x20e229…c50e", "0x26542d…7882", "0x2b464a…754f", "0x2f061a…c018", "0xbb7012…15dc", "0xcd0b67…47df", "0xf47027…0e11"]);
  assert.equal(traderDirectory.traders.filter(trader => copyableTrader(trader.wallet)).length, 7);
  assert(copyableTrader(demoAgent.wallet));
  // A live monitor with an NVDAc trade also counts as on record.
  const wallet = "0x26542d" + "0".repeat(28) + "7882";
  assert.equal(nvdaTradesOnRecord(wallet), 0);
  assert(copyableTrader(wallet, { trades: [{ symbol: "NVDAc" } as never] }));
  assert.equal(hiddenTradersLine(7), "7 more verified agents have no NVDAc trades yet and are not shown.");
  assert.equal(notCopyableNotice, "No NVDAc trades on record, copying not available.");
});

test("Explore, home, trader pages, the traders API and /copy all use the same rule", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const explore = read("../app/traders/page.tsx");
  assert.match(explore, /traderDirectory\.traders\.filter\(trader => copyableTrader\(trader\.wallet\) && matches\(trader\)/);
  assert.match(explore, /hiddenTradersLine\(notShown\)/);
  assert.match(read("../app/page.tsx"), /traderDirectory\.traders\.filter\(trader => copyableTrader\(trader\.wallet\)\)\.slice\(0, 3\)/);
  const profile = read("../app/traders/[wallet]/page.tsx");
  assert.match(profile, /\{copyable && <Link className="primary" href=\{"\/copy\?trader=" \+ wallet\}>/);
  assert.match(profile, /notCopyableNotice/);
  assert.doesNotMatch(profile, /notFound\(\);\n.*copyable/);
  const route = read("../app/api/v1/copy/[resource]/route.ts");
  assert.match(route, /traders: traderDirectory\.traders\.filter\(trader => copyableTrader\(trader\.wallet\)\)/);
  assert.match(route, /const nvdaTrades = nvdaTradesOnRecord\(target, current\);/);
  const page = read("../components/copy-workspace.tsx");
  assert.match(page, /const canSave = Boolean\(trader && \(!selected \|\| eligible \|\| admitted\) && !notCopyable\);/);
  // The client page never imports the snapshot-backed module.
  assert.doesNotMatch(page, /copy-trading\/copyable/);
});
