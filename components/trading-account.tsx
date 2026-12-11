"use client";

import Link from "next/link";
import { ArrowRight, LockKeyhole, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { formatUnits, isAddressEqual, type Address } from "viem";
import { api, walletSessionFailed } from "@/lib/copy-trading/browser-api";
import { accountOwnerBytes, accountRecovery, buildAccountRequest, buildPolicyRequest, defaultGrantDuration, grantDurationLabels, grantDurations, grantExecutionFee, grantOrderLimit, matchesOwnerRequest, ownerRequestId, nvdaDecimals, parseNvdaWithdrawal, pilotPerOrder, pilotTurnover, type GrantDuration, type AccountAction, type UnsignedAccountRequest, type TradingAccountView } from "@/lib/copy-trading/account-model";
import { followupChanged, followupKey, readFollowup, submitOwnerTransaction, walletRejected, withWalletPrompt, writeFollowup, type WalletFollowup } from "@/lib/copy-trading/browser-transactions";
import { parseUsdcBudget } from "@/lib/performance/copy-plan";
import { announceAccountChange, pollWhileVisible } from "@/lib/copy-trading/browser-poll";
import { expiredGrantNotice, grantControls } from "@/lib/copy-trading/grant-controls";
import { fundingDisabledReason } from "@/lib/copy-trading/model";
import { copyScopeNotice, grantDefaults, grantErrorText, grantFormBlock, grantFundingNeed, grantNeedText, nextStepTarget, savedLimitsText, waitTexts, type NextStepTarget } from "@/lib/copy-trading/copy-guide";
import { BetaNotice } from "./beta-notice";
import { copyExecutionFee, deployedCopyPolicy } from "@/lib/b20/copy-release";
import { baseChain, injectedWallet, useCopyWallet, usTradingNotice } from "./copy-wallet";
import { useCopyReads } from "./copy-reads";

const amount = (raw: string) => formatUnits(BigInt(raw), 6) + " USDC";
const timeLeft = (expiry: number) => {
  const minutes = Math.max(0, Math.floor((expiry * 1000 - Date.now()) / 60_000));
  return minutes >= 120 ? Math.floor(minutes / 60) + " h" : minutes + " min";
};
// "Execution fee: X USDC (N orders x 0.01), non-refundable" for the given grant limits.
function feeNotice(perOrder: bigint | null, total: bigint | null) {
  if (!perOrder || !total || total < perOrder) return null;
  return `Execution fee: ${formatUnits(grantExecutionFee(perOrder, total), 6)} USDC (${grantOrderLimit(perOrder, total)} orders x ${formatUnits(copyExecutionFee.perOrderRaw, 6)}), non-refundable`;
}
// Display only: a prepared request review scrolls into view once, when it appears.
const revealOnMount = (element: HTMLElement | null) => element?.scrollIntoView({ behavior: "smooth", block: "nearest" });
const nvdaAmount = (raw: string) => formatUnits(BigInt(raw), nvdaDecimals) + " NVDAc";
const states = {
  "setup-required": "Onchain setup required",
  "owner-only": "Primary wallet is the sole owner",
  "additional-owners": "Other owners detected",
  "ownership-unverified": "Ownership could not be verified",
};
const labels: Record<AccountAction, string> = {
  setup: "Set up Smart Wallet", fund: "Fund with USDC", withdraw: "Withdraw USDC", "withdraw-nvdac": "Withdraw NVDAc",
  revoke: "Remove additional owner", grant: "Authorize NVDAc copying", "revoke-grant": "Revoke copy grant",
};
const receiptLabels = { pending: "Pending Base finality", confirmed: "Confirmed", failed: "Failed verification or reverted", revoked: "Grant revoked" };
type Tracked = Extract<WalletFollowup, { hash: string }>;
type TransferAction = "fund" | "withdraw" | "withdraw-nvdac";
type ReviewAction = Exclude<AccountAction, TransferAction>;
type AccountHistory = Pick<TradingAccountView, "wallet" | "receipts">;
type AccountPermissions = Pick<TradingAccountView, "wallet" | "grant" | "copyGrantEnabled"> & { policyOnlyOwner?: boolean; finalityLevel?: "finalized" | "latest" };
type TrackedReceipt = NonNullable<AccountHistory["receipts"]>[number];

function download(name: string, contents: string) {
  const url = URL.createObjectURL(new Blob([contents], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function TradingAccountCard({ children }: { children: ReactNode }) {
  return <section className="copy-card account-lock">
    <ShieldCheck size={23} /><h2>Trading account</h2>
    <p>Coinbase Smart Wallet on Base.</p>
    {children}
  </section>;
}

export function AccountLink() {
  return <section className="copy-card account-lock">
    <LockKeyhole size={23} /><h2>Trading account</h2>
    <p>Open Wallet &amp; Account to review Coinbase Smart Wallet setup and recovery.</p>
    <Link className="copy-secondary" href="/copy/account">Manage trading account <ArrowRight size={16} /></Link>
    <p>Fund your Smart Wallet and authorize NVDAc copying on Wallet &amp; Account.</p>
  </section>;
}

// Display only: which blocks the one-page flow on /copy shows for its current step. Without it (Wallet & Account)
// everything renders as before. The request form, the review, wallet follow-up and receipts always render.
export type AccountFocus = "setup" | "fund" | "grant" | "live" | "stopped";
const focusParts: Record<AccountFocus, readonly string[]> = {
  setup: ["setup"], fund: ["metrics", "fund", "permission"], grant: ["permission"], live: ["metrics", "withdraw", "permission", "advanced"],
  // After Stop on /copy: one small wallet card that never hides Fund, Withdraw, Revoke or Renew.
  stopped: ["metrics", "fund", "withdraw", "permission", "advanced"],
};

export function TradingAccountPanel({ owner, version, planned, tradeLimit, copying = false, canStop, stopping, onStop, onSessionExpired, only }: {
  owner: Address; version: number; planned?: string; tradeLimit?: string; copying?: boolean; canStop: boolean; stopping: boolean; onStop(): void; onSessionExpired(): void;
  only?: AccountFocus;
}) {
  const show = (part: string) => !only || focusParts[only].includes(part);
  const wallet = useCopyWallet();
  const reads = useCopyReads();
  const [view, setView] = useState<TradingAccountView | null>(null);
  const [details, setDetails] = useState<AccountHistory | null>(() => reads?.fresh<AccountHistory>("account?view=history") ?? null);
  const [permissions, setPermissions] = useState<AccountPermissions | null>(null);
  const [permissionsError, setPermissionsError] = useState("");
  // Permissions load with the page; the section is no longer collapsed.
  const permissionsOpen = useRef(true);
  const [detailsError, setDetailsError] = useState("");
  const [receiptError, setReceiptError] = useState(false);
  const [loading, setLoading] = useState(false);
  const [preparingTransfer, setPreparingTransfer] = useState<TransferAction | null>(null);
  const inFlight = useRef(false);
  const [message, setMessage] = useState("");
  const [action, setAction] = useState<ReviewAction | null>(null);
  const [input, setInput] = useState("");
  const [total, setTotal] = useState("");
  const [duration, setDuration] = useState<GrantDuration>(defaultGrantDuration);
  // null shows the suggested top-up until the owner edits the amount.
  const [fundInput, setFundInput] = useState<string | null>(null);
  const [withdrawInput, setWithdrawInput] = useState("");
  const [followup, setFollowup] = useState<WalletFollowup | null>(null);
  const [prepared, setPrepared] = useState<UnsignedAccountRequest | null>(null);
  const tracking = useRef(false);
  const latestReceipts = useRef<TradingAccountView["receipts"]>(details?.receipts);
  const key = followupKey(owner);
  const revision = wallet.revision;
  const pendingReceipts = Boolean(details?.receipts?.some(item => item.state === "pending"));

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!reads) return;
    const result = await reads.read<TradingAccountView>("account?view=summary");
    if (signal?.aborted || revision.current !== version || !isAddressEqual(result.wallet, owner)) return;
    const snapshot = result.snapshot;
    reads.rememberAccountBalances(snapshot ? {
      balanceRaw: snapshot.balanceRaw, primaryUsdcRaw: snapshot.primaryUsdcRaw, allocatedRaw: snapshot.allocatedRaw,
      availableRaw: snapshot.availableRaw, nvdaBalanceRaw: result.nvdaBalanceRaw,
    } : undefined);
    setView(result);
  }, [owner, reads, revision, version]);

  const refreshDetails = useCallback(async (signal?: AbortSignal) => {
    if (!reads) return;
    const before = latestReceipts.current;
    try {
      const result = await reads.read<AccountHistory>("account?view=history");
      if (signal?.aborted || revision.current !== version || !isAddressEqual(result.wallet, owner)) return;
      if (latestReceipts.current === before) latestReceipts.current = result.receipts;
      setDetails({ ...result, receipts: latestReceipts.current });
      setDetailsError("");
    } catch (error) {
      if (signal?.aborted || revision.current !== version) return;
      if (walletSessionFailed(error)) onSessionExpired();
      setDetailsError(error instanceof Error ? error.message : "Wallet transaction history is unavailable.");
    }
  }, [owner, reads, revision, version, onSessionExpired]);

  const refreshPermissions = useCallback(async () => {
    if (!reads) return;
    try {
      const result = await reads.read<AccountPermissions>("account?view=details");
      if (revision.current !== version || !permissionsOpen.current) return;
      setPermissions(result);
      setPermissionsError("");
    } catch (error) {
      if (revision.current !== version || !permissionsOpen.current) return;
      if (walletSessionFailed(error)) onSessionExpired();
      setPermissionsError(error instanceof Error ? error.message : "Permissions are unavailable.");
    }
  }, [reads, revision, version, onSessionExpired]);

  useEffect(() => {
    function loadFollowup() { setFollowup(readFollowup(owner)); }
    function storage(event: StorageEvent) { if (event.key === key || event.key === null) loadFollowup(); }
    loadFollowup();
    window.addEventListener(followupChanged, loadFollowup);
    window.addEventListener("storage", storage);
    return () => {
      window.removeEventListener(followupChanged, loadFollowup);
      window.removeEventListener("storage", storage);
    };
  }, [owner, key]);

  useEffect(() => {
    const abort = new AbortController();
    void refresh(abort.signal).catch(error => {
      if (abort.signal.aborted || revision.current !== version) return;
      if (walletSessionFailed(error)) onSessionExpired();
      setMessage(error.message);
    });
    void refreshDetails(abort.signal);
    void refreshPermissions();
    return () => abort.abort();
  }, [refresh, refreshDetails, refreshPermissions, revision, version, onSessionExpired]);

  const track = useCallback(async (transaction: Tracked, signal?: AbortSignal) => {
    const result = await api<{ wallet: Address; receipt: TrackedReceipt }>("account", { action: "track", input: transaction }, signal, owner);
    if (signal?.aborted || revision.current !== version || !isAddressEqual(result.wallet, owner) ||
        result.receipt.hash.toLowerCase() !== transaction.hash.toLowerCase()) return;
    if (latestReceipts.current) {
      const rows = [result.receipt, ...latestReceipts.current.filter(item => item.hash !== result.receipt.hash)].slice(0, 12);
      latestReceipts.current = rows;
      reads?.remember("account?view=history", { wallet: owner, receipts: rows });
      setDetails(previous => ({ ...previous, wallet: owner, receipts: rows }));
    }
    const stored = readFollowup(owner);
    if (stored && "hash" in stored && stored.hash === transaction.hash) writeFollowup(owner, null);
    if (!latestReceipts.current || result.receipt.state !== "pending") await Promise.all([refresh(signal), refreshDetails(signal)]);
    if (result.receipt.state !== "pending" && permissionsOpen.current) void refreshPermissions();
    if (result.receipt.state !== "pending") announceAccountChange();
  }, [owner, reads, refresh, refreshDetails, refreshPermissions, revision, version]);

  useEffect(() => {
    if (!followup && !pendingReceipts) return;
    const abort = new AbortController();
    const poll = async () => {
      if (tracking.current || inFlight.current || revision.current !== version || document.visibilityState === "hidden") return;
      tracking.current = true;
      try {
        const submitted = readFollowup(owner);
        if (submitted && "hash" in submitted) await track(submitted, abort.signal);
        else if (pendingReceipts) {
          const status = await api<Pick<TradingAccountView, "wallet" | "receipts"> & { unavailable?: boolean }>("account",
            { action: "check-receipts" }, abort.signal, owner);
          if (!abort.signal.aborted && revision.current === version && isAddressEqual(status.wallet, owner)) {
            const before = latestReceipts.current ?? [];
            const changed = status.receipts?.filter(item => !before.some(prior => prior.hash === item.hash && prior.state === item.state));
            if (changed?.length) {
              latestReceipts.current = status.receipts;
              reads?.remember("account?view=history", { wallet: owner, receipts: status.receipts });
              reads?.invalidate("positions");
              setDetails(previous => ({ ...previous, wallet: owner, receipts: status.receipts }));
              void refresh().catch(error => { if (revision.current === version && walletSessionFailed(error)) onSessionExpired(); });
              if (permissionsOpen.current && changed.some(item => item.action === "grant" || item.action === "revoke" || item.action === "revoke-grant")) void refreshPermissions();
              announceAccountChange();
            }
            setReceiptError(Boolean(status.unavailable));
          }
        }
      } catch (error) {
        if (!abort.signal.aborted && revision.current === version) {
          if (walletSessionFailed(error)) onSessionExpired();
          else setReceiptError(true);
        }
      } finally { tracking.current = false; }
    };
    // Runs only while a receipt awaits Base finality or a submitted transaction is unresolved.
    const stopPolling = pollWhileVisible(() => void poll());
    if (pendingReceipts || followup && "hash" in followup) void poll();
    return () => {
      abort.abort();
      stopPolling();
    };
  }, [followup, owner, pendingReceipts, reads, refresh, refreshPermissions, revision, track, version, onSessionExpired]);

  async function guardWallet(provider = injectedWallet()) {
    const current = await wallet.readWallet(provider);
    if (provider !== injectedWallet() || wallet.revision.current !== version || current.chainId !== baseChain || !current.account || !isAddressEqual(owner, current.account)) {
      throw new Error("The connected wallet or network changed.");
    }
  }

  function run(work: () => Promise<void>, transfer?: TransferAction) {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    setPreparingTransfer(transfer ?? null);
    setMessage("");
    void work().catch(error => {
      if (wallet.revision.current !== version) return;
      if (walletSessionFailed(error)) onSessionExpired();
      else setMessage(error instanceof Error ? error.message : "Account request failed.");
    }).finally(() => { inFlight.current = false; setLoading(false); setPreparingTransfer(null); });
  }

  function choose(next: ReviewAction) {
    // The grant form starts from the saved strategy limits, so the fee is visible at once.
    const defaults = next === "grant" && planned && tradeLimit ? grantDefaults(planned, tradeLimit) : null;
    setAction(next);
    setPrepared(null);
    setInput(defaults?.perOrder ?? "");
    setTotal(defaults?.total ?? "");
    setMessage("");
  }

  async function prepareRequest(selectedAction: AccountAction, value: string) {
    const account = view?.account;
    if (!account) throw new Error("Set up your trading account first.");
    const transfer = selectedAction === "fund" || selectedAction === "withdraw" || selectedAction === "withdraw-nvdac";
    if (!transfer) await guardWallet();
    const parameters = selectedAction === "grant" ? { perOrder: value, total, duration } :
      selectedAction === "setup" || selectedAction === "revoke-grant" ? undefined : value;
    const result = await api<{ wallet: Address; request: UnsignedAccountRequest }>("account",
      { action: selectedAction, confirmed: true, ...(parameters !== undefined && { input: parameters }) }, undefined, owner);
    if (!transfer) await guardWallet();
    const request = result.request;
    const parsedAmount = selectedAction === "withdraw-nvdac" ? parseNvdaWithdrawal(value) : parseUsdcBudget(value);
    let expected: UnsignedAccountRequest | undefined;
    if (selectedAction === "setup") expected = buildAccountRequest(account, selectedAction);
    if (selectedAction === "revoke-grant") expected = buildPolicyRequest(account);
    if (selectedAction === "revoke" && /^\d{1,10}$/.test(value) && request.revokedOwner &&
        request.revokedOwner.toLowerCase() !== accountOwnerBytes(owner).toLowerCase()) {
      expected = buildAccountRequest(account, selectedAction, BigInt(value), request.revokedOwner);
    }
    if (transfer && parsedAmount) {
      expected = buildAccountRequest(account, selectedAction, parsedAmount);
    }
    if (selectedAction === "grant" && request.grant && parsedAmount && parsedAmount <= pilotPerOrder) {
      const cumulative = parseUsdcBudget(total);
      const now = Math.floor(Date.now() / 1000);
      const terms = request.grant;
      // The fee call is rebuilt here from the browser's own limits and the configured recipient,
      // so the signed batch must carry exactly this recipient and amount.
      const fee = cumulative ? grantExecutionFee(parsedAmount, cumulative) : null;
      if (cumulative && fee && cumulative >= parsedAmount && cumulative + fee <= pilotTurnover && terms.feeRaw === String(fee) &&
          Number.isSafeInteger(terms.expiry) && terms.expiry > now && terms.expiry <= now + grantDurations[duration] + 60 &&
          typeof terms.install === "boolean") {
        expected = buildPolicyRequest(account, { expiry: terms.expiry, install: terms.install,
          totalRaw: String(cumulative), perOrderRaw: String(parsedAmount), feeRaw: String(fee) });
      }
    }
    if (!expected || !isAddressEqual(owner, result.wallet) || !matchesOwnerRequest(expected, request)) {
      throw new Error("The transaction did not match the connected wallet and action.");
    }
    return request;
  }

  async function submit(request: UnsignedAccountRequest, provider = injectedWallet()) {
    await guardWallet(provider);
    if (!provider || request.chainId !== 8453 || !isAddressEqual(request.from, owner)) {
      throw new Error("Reconnect the owner wallet on Base.");
    }
    if (request.grant && request.grant.expiry <= Math.floor(Date.now() / 1000)) {
      throw new Error("This grant preparation expired. Prepare a fresh request.");
    }
    const accountAction = request.action;
    if (readFollowup(owner) || pendingAction(accountAction)) throw new Error("Wait for the previous wallet request to finish.");
    const requestId = ownerRequestId(request);
    try { writeFollowup(owner, { action: accountAction, requestId, awaitingWallet: true }); }
    catch { throw new Error("Allow browser storage so Agentrail can recover this transaction after a reload."); }
    let hash: Tracked["hash"];
    try {
      hash = await submitOwnerTransaction(provider, request);
    } catch (error) {
      if (walletRejected(error)) {
        writeFollowup(owner, null);
        setMessage("Transaction rejected in your wallet. You can try again.");
        return false;
      }
      throw new Error("Check your wallet for a submission before trying again.");
    }
    const followup = { hash, action: accountAction, requestId };
    // Capture the result even if the account page was unmounted while the wallet was open.
    writeFollowup(owner, followup);
    reads?.invalidate("positions");
    reads?.rememberAccountBalances(undefined);
    if (revision.current !== version) return true;
    setPrepared(null);
    setAction(null);
    setMessage("");
    try { await track(followup); }
    catch (error) {
      if (walletSessionFailed(error)) throw error;
    }
    return true;
  }

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!action) return;
    run(async () => setPrepared(await prepareRequest(action, input)));
  }

  function sendToWallet() {
    if (!prepared) return;
    run(() => withWalletPrompt(owner, async () => { await submit(prepared); }));
  }

  function sendFunds(selectedAction: TransferAction, value: string) {
    if (transferBlock(selectedAction)) return;
    if (!(selectedAction === "withdraw-nvdac" ? parseNvdaWithdrawal(value) : parseUsdcBudget(value))) {
      setMessage("Enter a positive USDC amount with at most six decimals.");
      return;
    }
    run(() => withWalletPrompt(owner, async () => {
      if (readFollowup(owner) || pendingAction(selectedAction)) throw new Error("Wait for the previous wallet request to finish.");
      const provider = injectedWallet();
      const current = wallet.wallet;
      if (!provider || wallet.revision.current !== version || current.chainId !== baseChain ||
          !current.account || !isAddressEqual(owner, current.account)) {
        throw new Error("Reconnect the owner wallet on Base.");
      }
      if (await submit(await prepareRequest(selectedAction, value), provider)) {
        if (selectedAction === "fund") setFundInput(null);
        if (selectedAction === "withdraw") setWithdrawInput("");
      }
    }), selectedAction);
  }

  function transferLabel(action: TransferAction, label: string) {
    if (preparingTransfer !== action) return label;
    if (!followup) return "Preparing…";
    return "hash" in followup ? "Submitted" : "Confirm in wallet…";
  }

  const pendingAction = (name: AccountAction) => details?.receipts?.some(item => item.action === name && item.state === "pending");
  function transferBlock(action: TransferAction) {
    if (loading) return "A wallet action is in progress.";
    if (followup) return "The previous wallet request still needs to be resolved.";
    if (pendingAction(action)) return waitTexts(permissions?.finalityLevel).transfer;
    if (!details) return detailsError ? "Transaction history is unavailable. Retry below." : "Checking transaction history…";
    return "";
  }
  const fundBlock = wallet.usBlocked ? usTradingNotice : transferBlock("fund");
  const withdrawBlock = transferBlock("withdraw");
  const account = view?.account;
  const snapshot = view?.snapshot;
  const nvdaBalance = view?.nvdaBalanceRaw;
  const cachedBalances = !view ? reads?.accountBalances() : undefined;
  const displayBalances = snapshot ?? cachedBalances;
  const displayedNvda = nvdaBalance ?? cachedBalances?.nvdaBalanceRaw;
  const owned = snapshot?.state === "owner-only" || snapshot?.state === "additional-owners";
  // The next grant needs the planned allocation plus its prepaid execution fee in the Smart Wallet.
  const plannedRaw = planned ? BigInt(planned) : BigInt(0);
  const { feeRaw: plannedFee, neededRaw } = grantFundingNeed(String(plannedRaw), tradeLimit);
  const shortfall = snapshot && neededRaw > BigInt(snapshot.balanceRaw) ? neededRaw - BigInt(snapshot.balanceRaw) : BigInt(0);
  const fundValue = fundInput ?? (shortfall > BigInt(0) ? formatUnits(shortfall, 6) : "");
  const fundHint = plannedRaw > BigInt(0) && snapshot ? `A new grant needs ${amount(String(plannedRaw))} allocation + ${amount(String(plannedFee))} execution fee = ${amount(String(neededRaw))} in the trading account. ` +
    (shortfall > BigInt(0) ? `Suggested top-up: ${amount(String(shortfall))}.` : "The trading account already covers this.") : "";
  const controls = grantControls(permissions?.grant?.state, { owned, grantEnabled: Boolean(permissions?.copyGrantEnabled) });
  const grantExpired = controls.expired;
  // Display only: the guided /copy page (only set) shows an active grant as one line with Revoke, without a second Authorize.
  const compactActive = Boolean(only) && permissions?.grant?.state === "confirmed" && !grantExpired;
  const showGrantButton = controls.showGrant && !compactActive;
  const savedLimits = savedLimitsText(planned, tradeLimit);
  // Display only: the grant form says why Review cannot run, right under the button, before and after the click.
  const connected = wallet.wallet;
  const grantInput = { perOrderRaw: parseUsdcBudget(input), totalRaw: parseUsdcBudget(total), allocationRaw: planned, tradeLimitRaw: tradeLimit,
    balanceRaw: snapshot?.balanceRaw, walletConnected: Boolean(connected.account && connected.chainId === baseChain && isAddressEqual(owner, connected.account)) };
  const grantBlock = action === "grant" && !prepared && !loading ? grantFormBlock(grantInput) : null;
  const grantError = action === "grant" && !prepared && message ? grantErrorText(message) : null;
  const grantNeed = action === "grant" ? grantNeedText(grantInput) : null;

  // A deep link from the Next step card opens its control once the reads it needs have loaded.
  // It only opens the form or focuses the field: every request still goes through review and the wallet.
  const deepLink = useRef<NextStepTarget | null | undefined>(undefined);
  useEffect(() => {
    if (deepLink.current === undefined) deepLink.current = nextStepTarget(window.location.search);
    const target = deepLink.current;
    if (!target || !view || loading) return;
    let focus: string | null = null;
    if (target === "setup") {
      if (!view.account) focus = "account-bind";
      else if (!view.snapshot) return;
      else if (view.snapshot.state === "setup-required") { choose("setup"); focus = "account-request-form"; }
    } else if (target === "fund") {
      if (!view.snapshot) return;
      if (owned && view.walletFunding) focus = "fund-amount";
    } else {
      if (!permissions && !permissionsError) return;
      if (controls.showGrant && !wallet.usBlocked) { choose("grant"); focus = "account-request-form"; }
      else focus = "copy-permission";
    }
    deepLink.current = null;
    if (focus) {
      const id = focus;
      requestAnimationFrame(() => {
        const element = document.getElementById(id);
        element?.scrollIntoView({ behavior: "smooth", block: "center" });
        (element instanceof HTMLInputElement ? element : element?.querySelector("input"))?.focus({ preventScroll: true });
      });
    }
    // choose() only resets local form state; the reads listed below decide when the link can be handled.
  }, [view, permissions, permissionsError, loading, owned, controls.showGrant, wallet.usBlocked]);

  return <>
    {view && !view.walletFunding && <p>{fundingDisabledReason}</p>}
    {message && !grantError && <p role="status" className="workspace-message">{message}</p>}
    {!view && !message && <p role="status">Loading account status…</p>}
    {!view && (message || loading) && <button className="copy-secondary" disabled={loading} onClick={() => run(async () => { await refresh(); })}>Retry account status</button>}
    {view && !account && <button id="account-bind" className="primary" disabled={loading} onClick={() => run(async () => {
      await guardWallet();
      await api("account", { action: "bind" }, undefined, owner);
      await refresh();
    })}>Create trading account record</button>}
    {account && <>
      <p className="full-wallet">{account.address}</p>
      <p>{!snapshot ? "Base account status unavailable." : snapshot.state !== "additional-owners" ? states[snapshot.state] :
        permissions?.policyOnlyOwner ? "Copy policy installed" : permissions || permissionsError ? states[snapshot.state] : "Checking owners…"}</p>
      {!snapshot && <button className="copy-secondary" disabled={loading} onClick={() => run(async () => { await refresh(); })}>Retry account status</button>}
    </>}
    {(account || cachedBalances) && show("metrics") && <dl className="copy-metrics">
        <div><dt>Trading account USDC</dt><dd>{displayBalances ? amount(displayBalances.balanceRaw) : "—"}</dd></div>
        <div><dt>Trading account NVDAc</dt><dd>{displayedNvda !== undefined ? nvdaAmount(displayedNvda) : "—"}</dd></div>
        <div><dt>Primary wallet USDC</dt><dd>{displayBalances ? amount(displayBalances.primaryUsdcRaw) : "—"}</dd></div>
        <div><dt>Planned allocation</dt><dd>{planned ? amount(planned) : "—"}</dd></div>
        <div><dt>Balance within plan</dt><dd>{displayBalances ? amount(displayBalances.allocatedRaw) : "—"}</dd></div>
        <div><dt>Balance above plan</dt><dd>{displayBalances ? amount(displayBalances.availableRaw) : "—"}</dd></div>
    </dl>}
    {account && <>
      {view?.walletFunding && owned && show("fund") && <form className="copy-form account-transfer" onSubmit={event => { event.preventDefault(); sendFunds("fund", fundValue); }}>
        <label>Fund amount (USDC)<input id="fund-amount" inputMode="decimal" maxLength={24} required value={fundValue}
          onChange={event => setFundInput(event.target.value)} /></label>
        {fundHint && <small>{fundHint}</small>}
        <button className="primary" aria-busy={preparingTransfer === "fund"} disabled={Boolean(fundBlock)} aria-describedby={fundBlock ? "fund-block" : undefined}>{transferLabel("fund", "Fund")}</button>
        {fundBlock && <small id="fund-block">{fundBlock}</small>}
      </form>}
      {owned && show("withdraw") && <form className="copy-form account-transfer" onSubmit={event => { event.preventDefault(); sendFunds("withdraw", withdrawInput); }}>
        <label>Withdraw amount (USDC)<input inputMode="decimal" maxLength={24} required value={withdrawInput}
          onChange={event => setWithdrawInput(event.target.value)} /></label>
        <button className="primary" aria-busy={preparingTransfer === "withdraw"} disabled={Boolean(withdrawBlock)} aria-describedby={withdrawBlock ? "withdraw-block" : undefined}>{transferLabel("withdraw", "Withdraw")}</button>
        {withdrawBlock && <small id="withdraw-block">{withdrawBlock}</small>}
      </form>}
      {owned && show("withdraw") && nvdaBalance && nvdaBalance !== "0" && !copying && <p role="note">You hold {nvdaAmount(nvdaBalance)}. Copying is off, so the trader&apos;s sells won&apos;t be copied for you. Withdraw it to your wallet to sell it yourself.</p>}
      {owned && show("withdraw") && nvdaBalance && nvdaBalance !== "0" && <button className="copy-secondary" disabled={Boolean(transferBlock("withdraw-nvdac"))}
        aria-busy={preparingTransfer === "withdraw-nvdac"} onClick={() => sendFunds("withdraw-nvdac", nvdaBalance)}>
        {transferLabel("withdraw-nvdac", `Withdraw ${nvdaAmount(nvdaBalance)}`)}
      </button>}
      {snapshot?.state === "setup-required" && show("setup") && <div className="strategy-controls">
        <button className="primary" disabled={loading} onClick={() => choose("setup")}>{labels.setup}</button>
        <p>Deploy the Smart Wallet once before funding it.</p>
      </div>}
      {show("permission") && <section id="copy-permission" className="account-request" aria-labelledby="copy-permission-title">
        <h3 id="copy-permission-title">Copy permission</h3>
        {owned && !permissions && !permissionsError && <p role="status">Loading permissions…</p>}
        {permissionsError && <p role="status">{permissionsError} <button className="copy-secondary" type="button" onClick={() => void refreshPermissions()}>Retry permissions</button></p>}
        {grantExpired && permissions?.grant?.terms && <p><strong>{expiredGrantNotice}</strong> Expired {new Date(permissions.grant.terms.expiry * 1000).toLocaleString()}.</p>}
        {compactActive && permissions?.grant?.terms && <p>Copy grant active, expires {new Date(permissions.grant.terms.expiry * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC · {amount(permissions.grant.terms.perOrderRaw)} per order · {amount(permissions.grant.terms.totalRaw)} total{permissions.grant.installed && " · Policy installed"}</p>}
        {permissions?.grant && !grantExpired && !(compactActive && permissions.grant.terms) && <p>{waitTexts(permissions?.finalityLevel).grant} {permissions.grant.state}{permissions.grant.terms && <> · {amount(permissions.grant.terms.perOrderRaw)} per order · {amount(permissions.grant.terms.totalRaw)} total · expires {new Date(permissions.grant.terms.expiry * 1000).toLocaleString()}{permissions.grant.state === "confirmed" && <> · {timeLeft(permissions.grant.terms.expiry)} left</>}</>}
          {permissions.grant.installed && " · Policy installed"}</p>}
        <div className="strategy-controls">
          {showGrantButton && <button className={controls.grantPrimary ? "primary" : "copy-secondary"} disabled={loading || wallet.usBlocked} title={wallet.usBlocked ? usTradingNotice : undefined} onClick={() => choose("grant")}>{controls.grantLabel}</button>}
          {showGrantButton && savedLimits && <small>{savedLimits}</small>}
          {showGrantButton && wallet.usBlocked && <small>{usTradingNotice}</small>}
          {permissions && controls.renewUnavailable && <small>Renewal is unavailable while the copy worker is offline.</small>}
          {controls.showRevoke && <button className="copy-secondary" disabled={loading} onClick={() => choose("revoke-grant")}>{labels["revoke-grant"]}</button>}
          {controls.showRevoke && <small>Revoking or stopping does not sell your NVDAc.</small>}
        </div>
      </section>}
      {show("advanced") && <details className="account-request">
          <summary>Advanced</summary>
          <p>{grantExpired && permissions?.grant?.installed ?
            "The expired copy policy cannot trade; removing it as an owner is optional cleanup and needs a wallet signature." :
            "Recovery tools. Removing an extra owner is optional and needs a wallet signature."}</p>
          <div className="strategy-controls">
            {snapshot?.state === "additional-owners" && <button className="copy-secondary" disabled={loading} onClick={() => choose("revoke")}>{labels.revoke}</button>}
            <button className="copy-secondary" onClick={() => download("agentrail-base-recovery.txt", accountRecovery(account))}>Download recovery instructions</button>
          </div>
      </details>}
      {action && <form id="account-request-form" className="copy-form account-request" data-action={action} onSubmit={prepare}>
        <h3>{action === "grant" ? controls.grantLabel : labels[action]}</h3>
        {action === "setup" ? <p>Create your Smart Wallet through the verified Coinbase factory.</p> :
          action === "revoke-grant" ? <p>Revoke the executor’s NVDAc authority on Base. You can remove the policy owner separately.</p> :
          action === "grant" ? <>
            {savedLimits && <p>{savedLimits} The limits below start from it, within the pilot caps.</p>}
            <p>{copyScopeNotice}</p>
            <BetaNotice />
            <label>Per-order limit (USDC)<input value={input} inputMode="decimal" maxLength={16} required disabled={loading}
              onChange={event => { setInput(event.target.value); setPrepared(null); }} /></label>
            <label>Cumulative limit (USDC)<input value={total} inputMode="decimal" maxLength={16} required disabled={loading}
              onChange={event => { setTotal(event.target.value); setPrepared(null); }} /></label>
            <label>Grant duration<select value={duration} disabled={loading}
              onChange={event => { setDuration(event.target.value as GrantDuration); setPrepared(null); }}>
              {(Object.keys(grantDurations) as GrantDuration[]).map(key =>
                <option key={key} value={key}>{grantDurationLabels[key]}{key === defaultGrantDuration ? " (default)" : ""}</option>)}
            </select></label>
            {feeNotice(parseUsdcBudget(input), parseUsdcBudget(total)) && <p><strong>{feeNotice(parseUsdcBudget(input), parseUsdcBudget(total))}</strong></p>}
            {grantNeed && <p className="grant-need">{grantNeed}</p>}
            <p>NVDAc only. Executor {deployedCopyPolicy.executor}. The grant expires {grantDurationLabels[duration]} after this request is prepared. The fee is sent to {copyExecutionFee.recipient} in the same transaction. Per-order and total limits still cap every copy order, and you can revoke at any time.</p>
          </> :
          <label>Additional owner index
            <input disabled={loading} inputMode="numeric" required maxLength={10} value={input}
              onChange={event => { setInput(event.target.value); setPrepared(null); }} /></label>}
        <button className="primary" disabled={loading || Boolean(grantBlock)}>Review unsigned request</button>
        {action === "grant" && (grantBlock ?? grantError) && <p className="grant-review-error" role="alert">{grantBlock ?? grantError}</p>}
      </form>}
      {prepared && <div className="account-request" data-action={prepared.action} ref={revealOnMount}>
        <strong>Review transaction · Base 8453</strong>
        <p className="full-wallet">Transaction target {prepared.to}</p>
        {prepared.revokedOwner && <p className="full-wallet">Owner {prepared.revokedIndex} · {prepared.revokedOwner}</p>}
        {prepared.grant && <p>NVDAc only · {amount(prepared.grant.perOrderRaw)} per order · {amount(prepared.grant.totalRaw)} total · expires {new Date(prepared.grant.expiry * 1000).toLocaleString()} ({grantDurationLabels[duration]})</p>}
        {prepared.grant?.feeRaw && <p><strong>{feeNotice(BigInt(prepared.grant.perOrderRaw), BigInt(prepared.grant.totalRaw))}</strong> · to {copyExecutionFee.recipient}</p>}
        <button type="button" className="primary" disabled={loading || Boolean(followup) || pendingAction(prepared.action) || (wallet.usBlocked && prepared.action === "grant")} onClick={sendToWallet}>Review in connected wallet</button>
        <button className="copy-secondary" onClick={() => download("agentrail-unsigned-base-request.json", JSON.stringify(prepared, null, 2))}>Download unsigned request</button>
      </div>}
    </>}
    {(account || details?.receipts?.length || followup) ? <>
      <h3 className="activity-heading">Wallet transactions</h3>
      {!details && !detailsError && <p role="status">Loading transaction history…</p>}
      {detailsError && <div><p role="status">{detailsError}</p><button className="copy-secondary" type="button" onClick={() => void refreshDetails()}>Retry transaction history</button></div>}
      {receiptError && pendingReceipts && <p role="status">Base could not verify some pending receipts. Agentrail will retry.</p>}
      {followup && ("hash" in followup ? <p role="status" data-action={followup.action}>Submitted to Base. Checking the receipt automatically. <a className="text-link" href={"https://basescan.org/tx/" + followup.hash}>Receipt</a></p> :
        <div className="account-request" data-action={followup.action}>
          <p role="status">{loading ? "Approve or reject the transaction in your wallet." :
            "Check your wallet activity. The wallet approval ended before Agentrail received a transaction hash."}</p>
          {!loading && <button className="copy-secondary" onClick={() => run(() => withWalletPrompt(owner, async () => {
            await guardWallet();
            if (window.confirm("Only continue if your wallet shows that the request was rejected or never submitted.")) {
              writeFollowup(owner, null);
              setMessage("Wallet review cleared. You can try again.");
            }
          }))}>My wallet shows no submission</button>}
        </div>)}
      {details?.receipts?.length ? <ul className="copy-trades">{details.receipts.map(item => <li key={item.hash}>
        <strong>{labels[item.action]}</strong><span>{item.state === "pending" ? waitTexts(permissions?.finalityLevel).pending : receiptLabels[item.state]}</span>
        <a className="text-link" href={"https://basescan.org/tx/" + item.hash}>Receipt</a>
      </li>)}</ul> : null}
    </> : null}
    <p><LockKeyhole size={15} /> Your connected wallet approves account transactions. Only the restricted executor can submit automatic NVDAc orders.</p>
    {canStop && <div className="strategy-controls">
      <button className="copy-secondary" disabled={stopping} onClick={onStop}>Stop copy strategy</button>
      <p>Stopping does not sell your NVDAc. Wallet permissions must be removed separately.</p>
    </div>}
  </>;
}
