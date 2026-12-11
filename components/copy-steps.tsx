"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, walletSessionFailed } from "@/lib/copy-trading/browser-api";
import { accountChanged, pollWhileVisible, receiptsChanged } from "@/lib/copy-trading/browser-poll";
import type { TradingAccountView } from "@/lib/copy-trading/account-model";
import { copySteps, stepAccountState, type CopyStep, type StepAccountState } from "@/lib/copy-trading/copy-guide";
import { useCopyReads } from "./copy-reads";

type Details = Pick<TradingAccountView, "wallet" | "grant" | "receipts">;

// Steps for a copy run, built from the account reads Wallet & Account already uses.
// Returns null until the account has been read. Start is gated on the same steps.
// With pollReceipts false (the account panel is on the same page and already polls pending receipts),
// the steps reload only from the panel's account-changed event, so one page never polls twice.
export function useCopySteps({ owner, enabled, strategy, running, finalityLevel, onSessionExpired, pollReceipts = true }: {
  owner: string | null; enabled: boolean; strategy: { allocationRaw: string; tradeLimitRaw: string } | null; running: boolean;
  finalityLevel?: "finalized" | "latest"; onSessionExpired(): void; pollReceipts?: boolean;
}): { steps: CopyStep[] | null; grant: Details["grant"] | null } {
  const reads = useCopyReads();
  const [balanceRaw, setBalance] = useState<string | null>(null);
  const [accountState, setAccountState] = useState<StepAccountState>("unknown");
  const [details, setDetails] = useState<Details | null>(null);
  const receipts = useRef<Details["receipts"]>(undefined);

  const load = useCallback(async () => {
    if (!reads || !enabled) return;
    try {
      const [summary, next] = await Promise.all([
        reads.read<TradingAccountView>("account?view=summary"), reads.read<Details>("account?view=details", true)]);
      setBalance(summary.snapshot?.balanceRaw ?? null);
      setAccountState(stepAccountState(summary));
      receipts.current = next.receipts;
      setDetails(next);
    } catch (error) {
      if (walletSessionFailed(error)) onSessionExpired();
    }
  }, [reads, enabled, onSessionExpired]);

  useEffect(() => {
    void load();
    // Returning from Wallet & Account (or a wallet popup) refreshes the steps.
    const wake = () => { if (document.visibilityState === "visible") void load(); };
    // Wallet & Account saw an owner receipt change (setup, fund, grant, revoke, withdraw).
    const changed = () => void load();
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener(accountChanged, changed);
    return () => {
      window.removeEventListener("focus", wake); document.removeEventListener("visibilitychange", wake);
      window.removeEventListener(accountChanged, changed);
    };
  }, [load, running]);

  const grantPending = Boolean(details?.receipts?.some(item => item.action === "grant" && item.state === "pending"));
  useEffect(() => {
    if (!grantPending || !owner || !pollReceipts) return;
    // While a grant receipt is pending, check it every 20 s, as Wallet & Account does, and reload the
    // account reads only when a receipt changed. This keeps one page under the shared per-minute limit.
    return pollWhileVisible(() => void api<Pick<TradingAccountView, "wallet" | "receipts">>("account", { action: "check-receipts" }, undefined, owner)
      .then(status => { if (receiptsChanged(receipts.current, status.receipts)) void load(); })
      .catch(error => { if (walletSessionFailed(error)) onSessionExpired(); }));
  }, [grantPending, load, owner, onSessionExpired, pollReceipts]);

  if (!enabled || !details) return { steps: null, grant: null };
  return { steps: copySteps({ strategy, balanceRaw, grantState: details.grant?.state, grantPending, running, finalityLevel, account: accountState }),
    grant: details.grant ?? null };
}
