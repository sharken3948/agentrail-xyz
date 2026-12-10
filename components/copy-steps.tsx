"use client";

import Link from "next/link";
import { CheckCircle2, Circle, CircleDot } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, walletSessionFailed } from "@/lib/copy-trading/browser-api";
import { pollWhileVisible } from "@/lib/copy-trading/browser-poll";
import type { TradingAccountView } from "@/lib/copy-trading/account-model";
import { copySteps, type CopyStep } from "@/lib/copy-trading/copy-guide";
import { useCopyReads } from "./copy-reads";

type Details = Pick<TradingAccountView, "wallet" | "grant" | "receipts">;
const icons = { done: CheckCircle2, current: CircleDot, todo: Circle };

// Steps for a copy run, built from the account reads Wallet & Account already uses.
// Returns null until the account has been read. Start is gated on the same steps.
export function useCopySteps({ owner, enabled, strategy, running, finalityLevel, onSessionExpired }: {
  owner: string | null; enabled: boolean; strategy: { allocationRaw: string; tradeLimitRaw: string } | null; running: boolean;
  finalityLevel?: "finalized" | "latest"; onSessionExpired(): void;
}): CopyStep[] | null {
  const reads = useCopyReads();
  const [balanceRaw, setBalance] = useState<string | null>(null);
  const [details, setDetails] = useState<Details | null>(null);

  const load = useCallback(async () => {
    if (!reads || !enabled) return;
    try {
      const [summary, next] = await Promise.all([
        reads.read<TradingAccountView>("account?view=summary"), reads.read<Details>("account?view=details", true)]);
      setBalance(summary.snapshot?.balanceRaw ?? null);
      setDetails(next);
    } catch (error) {
      if (walletSessionFailed(error)) onSessionExpired();
    }
  }, [reads, enabled, onSessionExpired]);

  useEffect(() => {
    void load();
    // Returning from Wallet & Account (or a wallet popup) refreshes the steps.
    const wake = () => { if (document.visibilityState === "visible") void load(); };
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    return () => { window.removeEventListener("focus", wake); document.removeEventListener("visibilitychange", wake); };
  }, [load, running]);

  const grantPending = Boolean(details?.receipts?.some(item => item.action === "grant" && item.state === "pending"));
  useEffect(() => {
    if (!grantPending || !owner) return;
    // While a grant receipt is pending, check it every 20 s, as Wallet & Account does (a few seconds in latest mode).
    return pollWhileVisible(() => void api("account", { action: "check-receipts" }, undefined, owner)
      .then(() => load()).catch(error => { if (walletSessionFailed(error)) onSessionExpired(); }), finalityLevel === "latest" ? 8_000 : undefined);
  }, [grantPending, load, owner, onSessionExpired, finalityLevel]);

  if (!enabled || !details) return null;
  return copySteps({ strategy, balanceRaw, grantState: details.grant?.state, grantPending, running, finalityLevel });
}

export function CopySteps({ steps }: { steps: CopyStep[] | null }) {
  if (!steps) return <p role="status">Checking your account…</p>;
  return <section className="copy-steps" aria-label="Steps to start copying">
    <h3>Steps to start copying</h3>
    <ol>{steps.map(step => {
      const Icon = icons[step.state];
      const link = step.state !== "done" && (step.key === "fund" || step.key === "authorize");
      return <li key={step.key} className={"copy-step copy-step-" + step.state} aria-current={step.state === "current" ? "step" : undefined}>
        <Icon size={16} aria-hidden />
        <span>{link ? <Link className="text-link" href={step.key === "authorize" ? "/copy/account#copy-permission" : "/copy/account"}>{step.label}</Link> : step.label}
          {step.state === "current" && step.detail && <small>{step.detail}</small>}</span>
      </li>;
    })}</ol>
  </section>;
}
