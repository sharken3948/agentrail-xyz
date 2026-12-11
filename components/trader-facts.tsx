import { exactUsdc } from "@/lib/copy-trading/copy-guide";
import type { TraderFacts } from "@/lib/copy-trading/trader-facts";

const utcDate = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);

// Recorded facts only. A value the record cannot prove reads "n/a".
export function TraderFactList({ facts, compact = false }: { facts: TraderFacts; compact?: boolean }) {
  const last = facts.lastNvda;
  return <dl className={compact ? "copy-metrics trader-facts" : "copy-metrics trader-facts trader-facts-wide"}>
    <div><dt>Recorded trades</dt><dd>{facts.trades.toLocaleString("en-US")} <small>({facts.nvdaTrades} NVDAc)</small></dd></div>
    <div><dt>Last NVDAc trade</dt><dd>{!last ? "None recorded" : compact ? (last.timestamp ? utcDate(last.timestamp) : "Block " + last.block.toLocaleString("en-US")) :
      <a className="text-link" href={"https://basescan.org/tx/" + last.hash}>{last.timestamp ? utcDate(last.timestamp) + " UTC" : "Base block " + last.block.toLocaleString("en-US")}</a>}</dd></div>
    <div><dt>Median trade size</dt><dd>{facts.typicalUsdcRaw ? exactUsdc(facts.typicalUsdcRaw) + " USDC" : "n/a"}</dd></div>
    <div><dt>Realized PnL</dt><dd>{facts.realizedRaw ? exactUsdc(facts.realizedRaw) + " USDC" : "n/a"}</dd></div>
  </dl>;
}
