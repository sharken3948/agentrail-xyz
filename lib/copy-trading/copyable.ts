import { walletSnapshot } from "@/lib/performance/local-snapshot";
import { isDemoAgent, notCopyableNotice } from "./copy-guide";
import type { Monitor } from "./monitor";

// A trader is offered for copying only with at least one NVDAc trade on record: in the Base snapshot or in its
// checked live monitor. The demo agent trades NVDAc in announced windows. Web only; the worker does not use this.
export function nvdaTradesOnRecord(wallet: string, monitor?: Pick<Monitor, "trades"> | null) {
  if (isDemoAgent(wallet)) return Math.max(1, monitor?.trades.filter(trade => trade.symbol === "NVDAc").length ?? 0);
  const snapshot = walletSnapshot.lookup(wallet)?.performance?.trades.filter(trade => trade.symbol === "NVDAc").length ?? 0;
  return snapshot + (monitor?.trades.filter(trade => trade.symbol === "NVDAc").length ?? 0);
}
export const copyableTrader = (wallet: string, monitor?: Pick<Monitor, "trades"> | null) => nvdaTradesOnRecord(wallet, monitor) > 0;
export { notCopyableNotice };
export const hiddenTradersLine = (count: number) =>
  `${count} more verified ${count === 1 ? "agent has" : "agents have"} no NVDAc trades yet and ${count === 1 ? "is" : "are"} not shown.`;
