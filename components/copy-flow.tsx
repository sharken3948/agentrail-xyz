"use client";

import { CheckCircle2, Circle, CircleDot } from "lucide-react";
import type { TradingAccountView } from "@/lib/copy-trading/account-model";
import { exactUsdc, type CopyStep } from "@/lib/copy-trading/copy-guide";
import type { AccountFocus } from "./trading-account";

const icons = { done: CheckCircle2, current: CircleDot, todo: Circle };

// Which account blocks the one-page flow shows for the current step. Null steps (loading or worker offline)
// show every block, exactly like Wallet & Account.
export function accountFocus(steps: CopyStep[] | null): AccountFocus | undefined {
  if (!steps) return undefined;
  const current = steps.find(step => step.state === "current")?.key;
  if (current === "create") return "setup";
  if (current === "fund") return "fund";
  if (current === "authorize" || current === "finalize") return "grant";
  return "live";
}

// Done steps read as one line, the current step carries its detail, later steps stay grey.
export function FlowStepLines({ steps }: { steps: CopyStep[] }) {
  return <ol className="flow-steps">{steps.map(step => {
    const Icon = icons[step.state];
    return <li key={step.key} className={"flow-step flow-step-" + step.state} aria-current={step.state === "current" ? "step" : undefined}>
      <Icon size={16} aria-hidden /><span>{step.label}{step.state === "current" && step.detail && <small>{step.detail}</small>}</span>
    </li>;
  })}</ol>;
}

// Live status from the grant terms the steps already read. Budget counts USDC, so copies smaller than the
// per-order limit leave more orders than the full-size count shown here.
export function liveGrantStatus(grant: TradingAccountView["grant"] | null, now: number) {
  const terms = grant?.terms;
  if (!grant || grant.state !== "confirmed" || !terms) return null;
  const seconds = Math.max(0, terms.expiry - Math.floor(now / 1000));
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60);
  const left = BigInt(terms.totalRaw) - BigInt(grant.usedRaw ?? "0");
  const budget = left > BigInt(0) ? left : BigInt(0);
  const perOrder = BigInt(terms.perOrderRaw);
  const fullOrders = perOrder > BigInt(0) ? budget / perOrder : BigInt(0);
  return {
    timeLeft: seconds === 0 ? "expired" : hours ? `${hours} h ${minutes} min left` : `${minutes} min left`,
    budget: `${exactUsdc(budget)} of ${exactUsdc(terms.totalRaw)} USDC budget left`,
    orders: `${fullOrders.toString()} full-size ${fullOrders === BigInt(1) ? "order" : "orders"} left at ${exactUsdc(perOrder)} USDC each`,
  };
}

// Order of the cards on /copy. Live mode puts Copying is on right after the trader. Sections 2 and 3 are one
// container (the single account panel lives in it), ordered inside by CSS.
// After Stop the flow starts again at section 1; sections 2 and 3 become small summary cards and the
// account panel's container becomes the Wallet and grant card at the bottom.
export function flowOrder(live: boolean, stopped = false) {
  if (stopped) return { trader: 1, wallet: 2, authorize: 3, start: 4, group: 5 };
  return live ? { trader: 1, start: 2, group: 3, wallet: 0, authorize: 0 } : { trader: 1, group: 2, start: 3, wallet: 0, authorize: 0 };
}

// One line for an active grant: expiry and limits, from the grant terms the steps already read.
export function activeGrantLine(grant: TradingAccountView["grant"] | null) {
  const terms = grant?.state === "confirmed" ? grant.terms : undefined;
  if (!terms) return null;
  const expiry = new Date(terms.expiry * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  return `Copy grant active, expires ${expiry} · ${exactUsdc(terms.perOrderRaw)} USDC per order · ${exactUsdc(terms.totalRaw)} USDC total`;
}
