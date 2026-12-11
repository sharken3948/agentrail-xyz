"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Activity, ArrowRight, ArrowUpRight, CheckCircle2, Wallet } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { formatUnits } from "viem";
import { executionBusy, parseAllocation, type CopyExecution, type CopyDecision, type Strategy, type StrategyEvent } from "@/lib/copy-trading/model";
import type { Monitor } from "@/lib/copy-trading/monitor";
import type { CopyOrderStatus } from "@/lib/copy-trading/order-journal";
import type { RealizedCopyPnl } from "@/lib/copy-trading/pnl";
import { baseChain, useCopyWallet, usTradingNotice } from "./copy-wallet";
import { useCopyReads } from "./copy-reads";
import { api, CopyRequestError, walletSessionFailed } from "@/lib/copy-trading/browser-api";
import { pollWhileVisible } from "@/lib/copy-trading/browser-poll";
import type { AccountSnapshot, TradingAccount } from "@/lib/copy-trading/account-model";
import { TradingAccountCard, TradingAccountPanel, AccountLink } from "./trading-account";
import { useCopySteps } from "./copy-steps";
import { accountFocus, activeGrantLine, flowOrder, FlowStepLines, liveGrantStatus } from "./copy-flow";
import { allocationOverPilotMessage, allocationWithinPilot, capacityFullNotice, copyScopeNotice, demoAgentLabel, demoAgentNotice, exactUsdc, grantFundingNeed, isDemoAgent, liveWatchText, notCopyableNotice, prepaidFeeText, prepareBlocksTrader, prepareText, sourceBlockText, startBlockedReason, startErrorText, waitTexts, type PrepareState, type SourceStatus } from "@/lib/copy-trading/copy-guide";
import { BetaNotice } from "./beta-notice";
import { shortWallet } from "./trader-cards";
import { parseBaseAddress } from "@/lib/wallets/model";

type View = "strategy" | "portfolio" | "activity" | "account";
type State = { wallet: string; strategy: Strategy | null; execution?: CopyExecution | null; workerReady?: boolean; workerCapacityFull?: boolean; lastSourceTradeAt?: number | null; finalityLevel?: "finalized" | "latest"; storage: "local" | "shared"; sourceStatus?: SourceStatus };
type Positions = { wallet: string; primaryUsdcRaw: string | null; tradingAccount?: TradingAccount | null; accountSnapshot?: AccountSnapshot | null;
  positionBlock?: string | null; positions: { token: string; symbol: string; balanceRaw: string; decimals: number }[];
  realizedPnl?: RealizedCopyPnl[] };
type TradingActivity = { wallet: string; activity: StrategyEvent[]; source: Monitor | null; decisions: CopyDecision[]; orders: CopyOrderStatus[] };
const statuses = { draft: "Draft", monitoring: "Active", paused: "Paused", stopped: "Stopped" };
const utc = (time: number) => new Date(time).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const executionStatuses = { queued: "Waiting for worker", running: "Copy worker running", stopping: "Stopped for new orders · reconciling", stopped: "Copy worker stopped", failed: "Copy worker stopped with an error" };
// "submitted" follows the finality mode through waitTexts().order.
const orderStatuses = { "awaiting-submission": "Submission being verified",
  unverified: "Settlement could not be verified", confirmed: "Confirmed settlement", failed: "Transaction reverted" };
type WorkspaceProps = { view: View; selected?: string };

export function CopySelection() {
  const selected = parseBaseAddress(useSearchParams().get("trader"))?.toLowerCase();
  return <CopyWorkspace key={selected ?? "strategy"} view="strategy" selected={selected} />;
}

export function CopyWorkspace(props: WorkspaceProps) {
  const { sessionStatus, wallet } = useCopyWallet();
  return <WorkspaceView key={wallet.version + ":" + (sessionStatus === "authenticated")} {...props} />;
}

function WorkspaceView({ view, selected }: WorkspaceProps) {
  const walletControl = useCopyWallet();
  const reads = useCopyReads();
  const { account, chainId, version } = walletControl.wallet;
  const detailResource = view === "portfolio" ? "positions" : view === "activity" ? "activity" : null;
  const [state, setState] = useState<State | null>(() => reads?.fresh<State>("strategy") ?? null);
  const [detail, setDetail] = useState<Positions | TradingActivity | null>(() =>
    detailResource ? reads?.fresh<Positions | TradingActivity>(detailResource) ?? null : null);
  const [allocationDraft, setAllocation] = useState<string>();
  const [tradeLimitDraft, setTradeLimit] = useState<string>();
  const [agentId, setAgentId] = useState("");
  const [registrationBlock, setRegistrationBlock] = useState("");
  const [admitted, setAdmitted] = useState(false);
  const [eligible, setEligible] = useState<boolean>();
  const [copyable, setCopyable] = useState<boolean>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  // Start shows its own progress and failure next to the button, and scrolls to the live status once it runs.
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const scrollToLive = useRef(false);
  // The trader check before Start: one automatic check per saved trader per page visit; the server adds its own cooldown.
  const [prepare, setPrepare] = useState<{ trader: string; state: PrepareState; retryAt?: number } | null>(null);
  const prepareTried = useRef(new Set<string>());
  const liveStatusRef = useRef<HTMLParagraphElement>(null);
  const latest = walletControl.revision;
  const sessionExpired = walletControl.sessionExpired;
  const expireAccountSession = useCallback(() => {
    sessionExpired();
  }, [sessionExpired]);
  const authenticated = walletControl.sessionStatus === "authenticated" && chainId === baseChain;
  const active = authenticated && account && state?.wallet.toLowerCase() === account.toLowerCase() ? state : null;
  const strategy = active?.strategy;
  // A new strategy starts with equal limits, which keep the prepaid execution fee at its lowest (2 orders).
  const allocation = allocationDraft ?? (strategy ? formatUnits(BigInt(strategy.allocationRaw), 6) : "0.05");
  const tradeLimit = tradeLimitDraft ?? (strategy ? formatUnits(BigInt(strategy.tradeLimitRaw), 6) : "0.05");
  const draftLimits = parseAllocation(allocation, tradeLimit);
  const feeText = draftLimits ? prepaidFeeText(draftLimits.allocationRaw, draftLimits.tradeLimitRaw) : null;
  const execution = active?.execution;
  const hasExecution = executionBusy(execution ?? undefined);
  const trader = selected ?? strategy?.trader;
  const changingTrader = Boolean(selected && strategy && selected !== strategy.trader);
  const saveDone = Boolean(strategy) && !changingTrader;
  // After Stop (strategy stopped, nothing running) the page starts again at section 1. Funds and the grant stay.
  const stoppedMode = saveDone && strategy?.status === "stopped" && !hasExecution;
  // A selected trader with no NVDAc trades on record is shown, but cannot be saved.
  const notCopyable = Boolean(selected && eligible && copyable === false);
  const canSave = Boolean(trader && (!selected || eligible || admitted) && !notCopyable);
  const showingDetail = authenticated && detail?.wallet.toLowerCase() === account?.toLowerCase() ? detail : null;
  // On /copy the account panel is part of the page and polls pending receipts itself, so the steps do not poll too.
  const { steps, grant: stepGrant } = useCopySteps({ owner: account ?? null, enabled: view === "strategy" && authenticated && Boolean(account) && Boolean(active?.workerReady),
    strategy: strategy ?? null, running: hasExecution, finalityLevel: active?.finalityLevel, onSessionExpired: expireAccountSession,
    pollReceipts: view !== "strategy" });
  const [editingStrategy, setEditingStrategy] = useState(false);
  // Start opens only when every checklist step before it is done (saved, funded, grant confirmed and not expired).
  // The trader must already be monitored (checked) before Start; say so before the click.
  const prepareCurrent = prepare && strategy && prepare.trader === strategy.trader ? prepare : null;
  const needsCheck = Boolean(active?.workerReady && strategy && !changingTrader && !hasExecution && active.sourceStatus !== "checked");
  const sourceBlock = needsCheck ? (prepareCurrent && prepareCurrent.state !== "ready" ? prepareText(prepareCurrent.state, prepareCurrent.retryAt)
    : stoppedMode ? "Press Save strategy to check this trader before you start again." : sourceBlockText(active?.sourceStatus)) : null;
  const canRecheck = Boolean(needsCheck && !stoppedMode && prepareCurrent && prepareCurrent.state !== "checking" && !prepareBlocksTrader(prepareCurrent.state)
    && prepareCurrent.state !== "daily-limit");
  // Check a saved trader that has no checked activity record yet, once per page visit.
  useEffect(() => {
    if (!needsCheck || !strategy || stoppedMode || busy || prepareTried.current.has(strategy.trader)) return;
    prepareTraderCheck(strategy);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsCheck, strategy?.trader, strategy?.status, stoppedMode, busy]);
  // A grant cannot be prepared while the saved strategy is set to monitoring. Before Start (no execution), return such a
  // strategy to paused once per revision; Start sets monitoring itself. Hosted worker only.
  const released = useRef(new Set<number>());
  useEffect(() => {
    const owner = active?.wallet;
    if (!owner || !active?.workerReady || !strategy || strategy.status !== "monitoring" || hasExecution || busy || inFlight.current ||
        released.current.has(strategy.revision)) return;
    released.current.add(strategy.revision);
    const revision = strategy.revision;
    void run(async () => {
      const next = await api<State>("strategy", { revision, action: "pause" }, undefined, owner);
      if (latest.current === version) showState(next);
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.wallet, active?.workerReady, strategy?.status, strategy?.revision, hasExecution, busy]);
  const startBlock = startBlockedReason(steps, active?.finalityLevel) ?? sourceBlock;
  // Section 3 says how much USDC the next grant needs in the Smart Wallet: the allocation plus its prepaid fee.
  const walletNeed = strategy ? grantFundingNeed(strategy.allocationRaw, strategy.tradeLimitRaw) : null;
  const grantWalletNeed = walletNeed && walletNeed.neededRaw > BigInt(0) ? `${formatUnits(walletNeed.neededRaw, 6)} USDC: ${formatUnits(BigInt(strategy!.allocationRaw), 6)} allocation plus ${formatUnits(walletNeed.feeRaw, 6)} prepaid fee.` : null;
  const strategyCollapsed = saveDone && !editingStrategy && !stoppedMode;
  const startReady = Boolean(steps?.find(step => step.key === "start")?.state === "current") && Boolean(active?.workerReady);
  const live = hasExecution;
  const liveStatus = hasExecution ? liveGrantStatus(stepGrant, Date.now()) : null;
  // After a successful Start the page switches to live mode; bring its status line into view once.
  useEffect(() => {
    if (!hasExecution || !scrollToLive.current) return;
    scrollToLive.current = false;
    liveStatusRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [hasExecution]);
  const focus = stoppedMode ? "stopped" : accountFocus(steps);
  const order = flowOrder(live, stoppedMode);
  const stepState = (key: string) => steps?.find(step => step.key === key)?.state;
  // Authorize is greyed until funding is done, current while granting or confirming, one line once confirmed.
  const authorizeDone = live || stepState("finalize") === "done";
  const authorizeCurrent = !authorizeDone && (stepState("authorize") === "current" || stepState("finalize") === "current");
  const authorizeLater = !authorizeDone && !authorizeCurrent && Boolean(steps);
  const walletReady = stepState("create") === "done" && stepState("fund") === "done";
  const grantLine = activeGrantLine(stepGrant);
  const authorizeFee = strategy ? prepaidFeeText(strategy.allocationRaw, strategy.tradeLimitRaw) : null;

  function showState(next: State) {
    reads?.remember("strategy", next);
    reads?.invalidate("positions", "activity");
    setState(next);
    setAllocation(undefined);
    setTradeLimit(undefined);
  }

  useEffect(() => {
    if (!selected || !account || !authenticated) return;
    const controller = new AbortController();
    void api<{ eligible: boolean; copyable?: boolean }>("trader-eligibility?wallet=" + encodeURIComponent(selected), undefined, controller.signal, account)
      .then(result => { if (!controller.signal.aborted && latest.current === version) { setEligible(result.eligible); setCopyable(result.copyable); } })
      .catch(error => {
        if (controller.signal.aborted || latest.current !== version) return;
        if (walletSessionFailed(error)) expireAccountSession();
        else { setEligible(false); setMessage(error.message); }
      });
    return () => controller.abort();
  }, [selected, account, authenticated, latest, version, expireAccountSession]);

  useEffect(() => {
    if (!reads || !authenticated) return;
    let disposed = false;
    const current = () => !disposed && latest.current === version;
    const onError = (error: unknown) => {
      if (!current()) return;
      if (walletSessionFailed(error)) expireAccountSession();
      else setMessage(error instanceof Error ? error.message : "Copy Trading is temporarily unavailable.");
    };
    function load(force = false) {
      if (!reads || document.visibilityState === "hidden") return;
      void reads.read<State>("strategy", force).then(next => {
        if (current()) setState(previous => (previous?.strategy?.revision ?? 0) <= (next.strategy?.revision ?? 0) ? next : previous);
      }).catch(onError);
      if (detailResource && (!force || detailResource === "activity")) {
        void reads.read<Positions | TradingActivity>(detailResource, force).then(next => {
          if (current()) setDetail(next);
        }).catch(onError);
      }
    }
    load();
    // Poll only while an execution is queued, running or stopping; a settled strategy refreshes when the tab returns.
    const stopPolling = hasExecution ? pollWhileVisible(() => load(true)) : null;
    const wake = () => load();
    if (!stopPolling) { document.addEventListener("visibilitychange", wake); window.addEventListener("focus", wake); }
    return () => { disposed = true; stopPolling?.(); document.removeEventListener("visibilitychange", wake); window.removeEventListener("focus", wake); };
  }, [reads, authenticated, detailResource, latest, version, expireAccountSession, hasExecution]);

  async function run(operation: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    const started = version;
    setBusy(true);
    setMessage("");
    try { await operation(); }
    catch (error) {
      if (latest.current === started) {
        if (walletSessionFailed(error)) expireAccountSession();
        setMessage(error instanceof CopyRequestError ? error.message : "The request did not complete. Check your wallet and try again.");
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!active || !trader || !canSave) return;
    if (!parseAllocation(allocation, tradeLimit)) {
      setMessage("Enter a positive allocation up to 2 USDC and a per-trade cap within it.");
      return;
    }
    const limits = parseAllocation(allocation, tradeLimit);
    if (limits && !allocationWithinPilot(limits.allocationRaw)) {
      setMessage(allocationOverPilotMessage);
      return;
    }
    void run(async () => {
      const next = await api<State>("strategy", { revision: strategy?.revision ?? 0, trader, allocation, tradeLimit }, undefined, active.wallet);
      if (latest.current === version) { showState(next); setEditingStrategy(false); setStartError(null); setMessage("Strategy saved. No USDC was moved."); }
    });
  }

  function prepareTraderCheck(target: Strategy) {
    const owner = active?.wallet;
    if (!owner || inFlight.current) return;
    prepareTried.current.add(target.trader);
    setPrepare({ trader: target.trader, state: "checking" });
    void run(async () => {
      try {
        // The check leaves the saved strategy as it is: a strategy set to monitoring would block the grant until Start.
        const state = active;
        const result = await api<{ prepare: { code: PrepareState; retryAt?: number }; sourceStatus: SourceStatus }>("monitor",
          { wallet: target.trader, prepare: true }, undefined, owner);
        if (latest.current !== version) return;
        setPrepare({ trader: target.trader, state: result.prepare.code, retryAt: result.prepare.retryAt });
        if (state && result.sourceStatus) showState({ ...state, sourceStatus: result.sourceStatus });
      } catch (error) {
        if (walletSessionFailed(error)) expireAccountSession();
        setPrepare({ trader: target.trader, state: "failed" });
      }
    });
  }

  function startCopying() {
    if (!strategy) return;
    setStartError(null);
    setStarting(true);
    scrollToLive.current = true;
    void run(async () => {
      try {
        const next = await api<State>("strategy", { revision: strategy.revision, action: "start" }, undefined, active?.wallet);
        if (latest.current === version) showState(next);
      } catch (error) {
        scrollToLive.current = false;
        if (walletSessionFailed(error)) expireAccountSession();
        setStartError(error instanceof CopyRequestError ? startErrorText(error.status, error.code) : startErrorText(0));
      } finally { setStarting(false); }
    });
  }

  function lifecycle(action: "start" | "monitor" | "pause" | "stop") {
    if (!strategy) return;
    void run(async () => {
      const next = await api<State>("strategy", { revision: strategy.revision, action }, undefined, active?.wallet);
      if (latest.current === version) { showState(next); setMessage(action === "start" ? "Start requested for your NVDAc strategy." :
        action === "stop" ? waitTexts(active?.finalityLevel).stopped : "Strategy updated."); }
    });
  }

  function check(wallet: string, id?: string) {
    void run(async () => {
      const result = await api<{ status: string; monitor: Monitor | null }>("monitor", {
        wallet, ...(id && { agentId: id, ...(registrationBlock && { registrationBlock }) }),
      }, undefined, active?.wallet);
      if (latest.current !== version) return;
      if (id && result.monitor?.trades.length && ["checked", "catching-up"].includes(result.status)) {
        setAdmitted(true);
        setMessage("Verified B20 trades found. You can now save this trader.");
        return;
      }
      if (id) {
        setMessage(result.monitor && result.monitor.through < result.monitor.from && result.status === "checked"
          ? waitTexts(active?.finalityLevel).registration
          : "No eligible B20 trade in the checked window.");
        return;
      }
      const next = await api<TradingActivity>("activity", undefined, undefined, account ?? undefined);
      if (latest.current === version) {
        reads?.remember("activity", next);
        setDetail(next);
        setMessage(result.status === "identity-changed" ? "The ERC-8004 binding changed. Monitoring is locked."
          : result.status === "gap" ? "A checkpoint mismatch blocked new data."
          : "Monitoring status updated. Open Trading Activity to see the checked interval.");
      }
    });
  }


  const currentPositions = showingDetail && "primaryUsdcRaw" in showingDetail ? showingDetail : null;
  const currentActivity = showingDetail && "activity" in showingDetail ? showingDetail : null;
  return <>
    {(walletControl.restoring || account && chainId === baseChain && walletControl.sessionStatus === "checking") ?
      <p role="status">Checking wallet session…</p> : !authenticated && <section className="copy-card workspace-auth">
      <Wallet size={24} /><div><h2>{account ? "Verify your wallet" : "Connect your wallet"}</h2>
        <p>{account ? (chainId === baseChain ? "Sign a message to access your strategy. This signature cannot move funds." : "Switch to Base to continue.") : "Connect a browser wallet to save and manage your copy strategy."}</p></div>
      <button className="primary" type="button" disabled={busy || walletControl.busy}
        onClick={!account ? walletControl.connect : chainId !== baseChain ? walletControl.switchToBase : walletControl.signIn}>
        {!account ? "Connect wallet" : chainId !== baseChain ? "Switch to Base" : walletControl.sessionStatus === "unavailable" ? "Retry session check" : "Sign in with wallet"}
      </button>
      {walletControl.error && <p className="copy-error" role="alert">{walletControl.error}</p>}
    </section>}
    {message && <p className="workspace-message" role="status">{message}</p>}
    {(view === "strategy" || view === "account") && active?.workerReady && active.workerCapacityFull && !hasExecution &&
      <p className="capacity-notice" role="alert">{capacityFullNotice} Nothing needs to be signed until a slot is free.</p>}
    {view === "strategy" && <div className="copy-steps-flow">
      <section id="copy-strategy" className="copy-card flow-card" style={{ order: order.trader }}>
        <div className="copy-section-head"><div><h2>1. Trader and limits</h2></div>
          {strategy && !changingTrader && <span className="strategy-status">{execution && hasExecution ? executionStatuses[execution.status] :
            strategy.status === "stopped" && execution ? "Copying off" : active?.workerReady && !hasExecution && (strategy.status === "monitoring" || strategy.status === "paused") ? "Not started" : statuses[strategy.status]}</span>}</div>
        {needsCheck && <div className="trader-check">
          {prepareCurrent?.state === "checking" ? <p role="status">{prepareText("checking")}</p> : sourceBlock && <p className="copy-error" role="alert">{sourceBlock}</p>}
          {canRecheck && <button type="button" className="copy-secondary" disabled={busy || Boolean(prepareCurrent?.retryAt && prepareCurrent.retryAt > Date.now())}
            onClick={() => strategy && prepareTraderCheck(strategy)}>Check again</button>}
        </div>}
        {active?.workerReady && strategy && !changingTrader && !hasExecution && active.sourceStatus === "checked" &&
          <p className="trader-ready" role="status">{prepareText("ready")}</p>}
        {strategyCollapsed ? <p className="flow-summary"><CheckCircle2 size={16} aria-hidden />
          <span>{isDemoAgent(strategy!.trader) ? demoAgentLabel : "Trader"} <Link className="text-link" href={"/traders/" + strategy!.trader}>{shortWallet(strategy!.trader)}</Link>
            {" · "}{exactUsdc(strategy!.allocationRaw)} USDC allocation · {exactUsdc(strategy!.tradeLimitRaw)} USDC per trade</span>
          {!hasExecution && <button type="button" className="copy-secondary" onClick={() => setEditingStrategy(true)}>Change</button>}</p> : <>
        {stoppedMode && <p role="status">Copying is stopped. Your Smart Wallet funds and the onchain grant were not changed. Pick a trader and limits to start again, or press Start below to copy with your saved ones.</p>}
        <p>Pick a trader and your USDC limits. Agentrail copies their NVDAc trades from your own Smart Wallet while your grant is active. Only NVDAc trades are copied.</p>
        {authenticated && !active && <p role="status">Loading strategy…</p>}
        {trader ? <Link className="selected-trader" href={"/traders/" + trader}><span>{isDemoAgent(trader) ? demoAgentLabel : "Trader"}</span><strong>{shortWallet(trader)}</strong><ArrowUpRight size={16} /></Link>
          : <Link className="copy-secondary" href="/traders">Choose a trader <ArrowRight size={16} /></Link>}
        {trader && isDemoAgent(trader) && <p role="note">{demoAgentNotice}</p>}
        <p role="note">{copyScopeNotice}</p>
        <BetaNotice />
        {changingTrader && strategy && <p>Save this trader to change your strategy. <Link className="text-link" href="/copy">Open saved strategy for {shortWallet(strategy.trader)}</Link></p>}
        {selected && authenticated && eligible === undefined && <p role="status">Checking trader eligibility…</p>}
        {notCopyable && <p className="copy-error" role="alert">{notCopyableNotice} Choose another trader in <Link className="text-link" href="/traders">Explore Traders</Link>.</p>}
        {selected && eligible === false && !admitted && <form className="copy-form" onSubmit={event => { event.preventDefault(); check(selected, agentId); }}>
          <label>ERC-8004 agent ID<input disabled={!active || busy} required pattern="[0-9]{1,78}" inputMode="numeric" value={agentId} onChange={event => setAgentId(event.target.value)} /></label>
          <label>Registration block (optional)<input disabled={!active || busy} pattern="[0-9]{1,14}" inputMode="numeric"
            value={registrationBlock} onChange={event => setRegistrationBlock(event.target.value)} /></label>
          <button disabled={!active || busy} className="copy-secondary">Check eligibility</button>
        </form>}
        {canSave && !hasExecution && <form id="copy-strategy-form" className="copy-form" onSubmit={save}>
          <div className="copy-form-fields">
            <label>Allocation (USDC)<input disabled={!active || busy} required inputMode="decimal" maxLength={16} placeholder="0.05" value={allocation} onChange={event => setAllocation(event.target.value)} /></label>
            <label>Per-trade cap (USDC)<input disabled={!active || busy} required inputMode="decimal" maxLength={16} placeholder="0.05" value={tradeLimit} onChange={event => setTradeLimit(event.target.value)} /></label>
          </div>
          {feeText && <small>{feeText} Equal limits keep the fee lowest.</small>}
          <button disabled={!active || busy} className="primary">Save strategy</button>
          {active?.storage === "local" && <small>Local strategies last for the current server session.</small>}
        </form>}
        </>}
        {execution && (execution.reason || hasExecution && !active?.workerReady) &&
          <p role="status">{execution.reason ?? "Worker heartbeat unavailable."}</p>}
        {strategy && !changingTrader && <div className="strategy-controls">
          {!hasExecution && active?.workerReady && walletControl.usBlocked && <small>{usTradingNotice}</small>}
          {!hasExecution && !active?.workerReady && <p>Copy worker unavailable. Monitoring and wallet recovery are available.</p>}
          {!hasExecution && !active?.workerReady && (strategy.status === "monitoring" ? <><button className="copy-secondary" disabled={busy} onClick={() => lifecycle("pause")}>Pause monitoring</button>
            <button className="copy-secondary" disabled={busy} onClick={() => check(strategy.trader)}>Check latest activity</button></> :
            strategy.status !== "stopped" && <button className="copy-secondary" disabled={busy} onClick={() => lifecycle("monitor")}>
              {strategy.status === "paused" ? "Resume monitoring" : "Start monitoring"}</button>)}
          {/* Before Start there is nothing to stop; with the worker ready, Stop lives in the live card. */}
          {!hasExecution && !active?.workerReady && strategy.status !== "stopped" && strategy.status !== "draft" && <button className="copy-secondary" disabled={busy} onClick={() => lifecycle("stop")}>Stop strategy</button>}
          {!hasExecution && !active?.workerReady && strategy.status !== "stopped" && strategy.status !== "draft" && <small>Stopping does not sell your NVDAc.</small>}
        </div>}
      </section>
      {/* Sections 2 and 3 share one container so the single account panel never moves in the tree. Its blocks are
          placed under the right heading by CSS order (app/globals.css, .flow-group). */}
      <div className={"copy-card flow-card flow-group" + (live ? " is-live" : "") + (stoppedMode ? " is-stopped" : "") + (saveDone ? "" : " flow-later")
        + (!stoppedMode && (authorizeLater || !saveDone) ? " authorize-later" : "") + (!stoppedMode && authorizeCurrent ? " authorize-current" : "")} style={{ order: order.group }}>
        <div className="flow-wallet-head">
          <h2>{stoppedMode ? "Wallet and grant" : live ? "Smart Wallet" : "2. Smart Wallet and fund"}</h2>
          {steps && !live && !stoppedMode && <FlowStepLines steps={steps.filter(step => step.key === "create" || step.key === "fund")} />}
          {!saveDone && <p>Save your trader and limits first.</p>}
        </div>
        <div className="flow-authorize-head" hidden={stoppedMode}>
          <h2>{authorizeDone && <CheckCircle2 size={20} aria-hidden />}{live ? "Copy grant" : "3. Authorize NVDAc copying"}</h2>
          {!authorizeDone && <>
            {steps && <FlowStepLines steps={steps.filter(step => step.key === "authorize" || step.key === "finalize")} />}
            <p>You allow Agentrail&apos;s restricted executor to copy only the NVDAc trades of {strategy ? <>trader <strong>{shortWallet(strategy.trader)}</strong></> : "your chosen trader"} from
              your Smart Wallet, up to the per-order limit and total limit of your grant{strategy ? <> (your saved limits: {exactUsdc(strategy.tradeLimitRaw)} USDC per order, {exactUsdc(strategy.allocationRaw)} USDC total)</> : null}, for the duration you choose.
              {authorizeFee ? " " + authorizeFee : ""} You can revoke the grant anytime. Revoking does not sell your NVDAc.</p>
            <BetaNotice />
            {authorizeLater && <p>{grantWalletNeed ? "This opens when your Smart Wallet holds " + grantWalletNeed : "This opens when your Smart Wallet is funded."}</p>}
          </>}
        </div>
        {!saveDone ? null : authenticated && account ?
          <TradingAccountPanel key={account + ":" + version + ":" + (strategy?.allocationRaw ?? "") + ":" + (strategy?.tradeLimitRaw ?? "")} owner={account} version={version} only={focus}
            planned={strategy?.allocationRaw} tradeLimit={strategy?.tradeLimitRaw} copying={hasExecution} canStop={false}
            stopping={busy} onStop={() => lifecycle("stop")} onSessionExpired={expireAccountSession} /> :
          <p>Sign in to set up your Smart Wallet.</p>}
      </div>
      <section className={"copy-card flow-card" + (hasExecution || startReady ? "" : " flow-later")} style={{ order: order.start }} aria-labelledby="flow-live-title">
        <h2 id="flow-live-title">{hasExecution ? "Copying is on" : "4. Start copying"}</h2>
        {hasExecution ? <>
          {strategy && execution && <p ref={liveStatusRef} className="flow-live-status" role="status">{liveWatchText(execution.status === "running", shortWallet(strategy.trader), execution.expiresAt)}</p>}
          {liveStatus && <p className="flow-live-status" role="status">Grant {liveStatus.timeLeft} · {liveStatus.budget} · {liveStatus.orders}</p>}
          <p className="copy-footnote">Last source trade: {active?.lastSourceTradeAt ? utc(active.lastSourceTradeAt) : "none yet"}. Agentrail copies only trades made after you press Start.</p>
          <div className="strategy-controls">
            <button className="copy-secondary" disabled={busy} onClick={() => lifecycle("stop")}>Stop copying</button>
            <small>Stopping does not sell your NVDAc. Revoke is under Copy grant, Withdraw under Smart Wallet.</small>
          </div>
        </> : startReady ? <>
          {!active?.workerCapacityFull && <button type="button" className="primary" disabled={busy || walletControl.usBlocked || Boolean(startBlock)} aria-busy={starting}
            aria-describedby={startError ? "start-error" : startBlock ? "start-block" : undefined} onClick={startCopying}>{starting ? "Starting…" : "Start NVDAc copying"}</button>}
          {startError && <p id="start-error" className="copy-error" role="alert">{startError}</p>}
          {walletControl.usBlocked && <small>{usTradingNotice}</small>}
          {startBlock && !walletControl.usBlocked && <small id="start-block">{startBlock}</small>}
        </> : <p>Start opens when every step above is done.</p>}
        <Link className="text-link view-copies" href="/copy/activity">View your copies <ArrowRight size={15} /></Link>
      </section>
      {stoppedMode && <section className="copy-card flow-card" style={{ order: order.wallet }} aria-labelledby="flow-stopped-wallet">
        <h2 id="flow-stopped-wallet">2. Smart Wallet and fund</h2>
        {walletReady ? <p className="flow-summary"><CheckCircle2 size={16} aria-hidden /><span>Smart Wallet created and funded. Balance and Withdraw are in Wallet and grant below.</span></p> : <>
          {steps && <FlowStepLines steps={steps.filter(step => step.key === "create" || step.key === "fund")} />}
          <p>Fund your Smart Wallet in Wallet and grant below.</p>
        </>}
      </section>}
      {stoppedMode && <section className={"copy-card flow-card" + (authorizeCurrent ? " flow-current" : "")} style={{ order: order.authorize }} aria-labelledby="flow-stopped-grant">
        <h2 id="flow-stopped-grant">3. Authorize NVDAc copying</h2>
        {authorizeDone && grantLine ? <p className="flow-summary"><CheckCircle2 size={16} aria-hidden /><span>{grantLine}. Nothing was revoked. Revoke is in Wallet and grant below.</span></p> : <>
          {steps && <FlowStepLines steps={steps.filter(step => step.key === "authorize" || step.key === "finalize")} />}
          <p>{stepGrant?.state === "expired" ? "Your copy grant expired. No trades can run. Use Renew grant in Wallet and grant below." :
            "Authorize NVDAc copying in Wallet and grant below."} The grant pays the prepaid execution fee when you authorize.</p>
          <BetaNotice />
        </>}
      </section>}
    </div>}
    {view === "portfolio" && <div className="workspace-grid">
      <section className="copy-card"><h2>Copy portfolio</h2><p>Balances of your trading account (Coinbase Smart Wallet) on Base. <Link className="text-link" href="/copy/activity">See copy orders in Activity</Link></p>
        {authenticated && !currentPositions && <p role="status">Loading Base balances…</p>}
        <dl className="copy-metrics"><div><dt>Planned allocation</dt><dd>{strategy ? exactUsdc(strategy.allocationRaw) + " USDC" : "—"}</dd></div>
          <div><dt>Your wallet USDC</dt><dd>{currentPositions?.primaryUsdcRaw != null ? exactUsdc(currentPositions.primaryUsdcRaw) + " USDC" : "—"}</dd></div></dl>
        {currentPositions?.tradingAccount && <dl className="copy-metrics">
          <div><dt>Trading account USDC</dt><dd>{currentPositions.accountSnapshot ? exactUsdc(currentPositions.accountSnapshot.balanceRaw) + " USDC" : "Unavailable"}</dd></div>
          <div><dt>Balance above plan</dt><dd>{currentPositions.accountSnapshot ? exactUsdc(currentPositions.accountSnapshot.availableRaw) + " USDC" : "Unavailable"}</dd></div>
        </dl>}
        {currentPositions?.tradingAccount && <><h3 className="activity-heading">On-chain B20 holdings</h3>
          {currentPositions.positionBlock ? currentPositions.positions.length ? <ul className="copy-trades">
            {currentPositions.positions.map(position => <li key={position.token}><strong>{position.symbol}</strong>
              <span>{formatUnits(BigInt(position.balanceRaw), position.decimals)} {position.symbol}</span></li>)}</ul> :
            <p>No supported B20 tokens held at the checked Base block.</p> :
            <p>Holdings are unavailable until account setup and Base balances are verified.</p>}
          <h3 className="activity-heading">Realized copy PnL</h3>
          {currentPositions.realizedPnl?.length ? <ul className="copy-trades">
            {currentPositions.realizedPnl.map(item => <li key={item.token}><strong>{item.symbol} · {formatUnits(BigInt(item.usdcRaw), 6)} USDC</strong>
              <span>Before gas · through Base block {Number(item.through).toLocaleString("en-US")}</span></li>)}</ul> :
            <p>Shown when a buy and sell settle close together; full P/L coming.</p>}</>}
        {currentPositions?.primaryUsdcRaw === null && <p>Base balance could not be read.</p>}
        {active && <button className="copy-secondary" disabled={busy} onClick={() => void run(async () => {
          const next = await reads?.read<Positions>("positions", true);
          if (next && latest.current === version) setDetail(next);
        })}>Refresh Base balance</button>}
      </section>
      <AccountLink />
    </div>}
    {view === "activity" && <div className="workspace-grid">
      <section className="copy-card"><h2><Activity size={19} /> Copy decisions</h2><p>Review signals, order status and confirmed Base settlements for your strategy.</p>
        {currentActivity?.decisions?.length ? <ul className="copy-trades">{currentActivity.decisions.slice(0, 8).map(item => {
          const order = currentActivity.orders?.find(candidate => candidate.id === item.id);
          return <li key={item.id + ":" + item.revision}><div><strong>{item.side} · {item.symbol}</strong>
            <p>{order ? (order.status === "submitted" ? waitTexts(active?.finalityLevel).order : orderStatuses[order.status as Exclude<typeof order.status, "submitted">]) : (item.status === "eligible" ? "Passed market review" : "Rejected") + " · " + item.reason}</p>
            {order?.settlement && item.quote && <p>{item.side === "BUY"
              ? exactUsdc(order.settlement.inputRaw) + " USDC → " + formatUnits(BigInt(order.settlement.outputRaw), item.quote.tokenDecimals) + " " + item.symbol
              : formatUnits(BigInt(order.settlement.inputRaw), item.quote.tokenDecimals) + " " + item.symbol + " → " + exactUsdc(order.settlement.outputRaw) + " USDC"}</p>}</div>
            <a className="text-link" href={"https://basescan.org/tx/" + (order?.hash ?? item.hash)}>
              {order?.hash ? "Copy receipt" : "Source receipt"} <ArrowUpRight size={14} /></a></li>;
        })}</ul> :
          authenticated && !currentActivity ? <p role="status">Loading activity…</p> : <p>Verified signals will appear here as they are reviewed.</p>}
        <h2 className="activity-heading">Strategy history</h2>
        {currentActivity?.activity.length ? <ul className="copy-trades">{currentActivity.activity.map((item, index) =>
          <li key={item.time + ":" + index}><strong>{statuses[item.status]}</strong><span>{new Date(item.time).toISOString().slice(0, 16).replace("T", " ")} UTC</span></li>)}</ul> :
          <p>Strategy updates will appear here after you save a strategy.</p>}
      </section>
      <section className="copy-card"><h2>Source activity</h2>
        <p>{currentActivity?.source ? "Checked through Base block " + currentActivity.source.through.toLocaleString("en-US") + "."
          : "Source trades appear here once the worker has checked them."}</p>
        {strategy?.status === "monitoring" && !active?.workerReady && <button type="button" className="copy-secondary" disabled={busy} onClick={() => check(strategy.trader)}>Check latest activity</button>}
        {strategy && <div className="strategy-controls"><Link className="text-link" href={"/traders/" + strategy.trader}>View source trader <ArrowRight size={16} /></Link></div>}
        {currentActivity?.source?.trades.length ? <ul className="copy-trades">{currentActivity.source.trades.slice(0, 8).map(trade =>
          <li key={trade.hash + ":" + trade.logIndex}><strong>{trade.side} · {trade.symbol}</strong><a className="text-link" href={"https://basescan.org/tx/" + trade.hash}>{exactUsdc(trade.usdcRaw)} USDC <ArrowUpRight size={14} /></a></li>)}</ul> : null}
        {strategy?.status === "monitoring" && !hasExecution && !active?.workerReady && <button type="button" className="copy-secondary" disabled={busy} onClick={() => void run(async () => {
          const result = await api<{ reason?: string; decision?: CopyDecision; quote: CopyDecision["quote"] | null }>("review", undefined, undefined, account ?? undefined);
          const refreshed = await api<TradingActivity>("activity", undefined, undefined, account ?? undefined);
          if (latest.current !== version) return;
          reads?.remember("activity", refreshed);
          setDetail(refreshed);
          setMessage(result.quote
            ? result.decision?.side + " review for " + exactUsdc(result.quote.usdcRaw) + " USDC. Price impact " + (result.quote.impactBps / 100) +
              "%. Slippage limit " + (result.quote.slippageBps / 100) + "%. No trade was placed."
            : result.reason ?? "No eligible order to review.");
        })}>Review next signal</button>}
      </section>
    </div>}
    {view === "account" && <div className="workspace-grid">
      <section className="copy-card"><h2>Connected wallet</h2><p className="full-wallet">{account ?? "No wallet connected"}</p>
        <p>{authenticated ? "Verified for strategy access." : walletControl.restoring || walletControl.sessionStatus === "checking" ? "Checking wallet session…" : "Wallet sign-in is required to manage a strategy."}</p>
        {authenticated && <button className="copy-secondary" disabled={busy} onClick={walletControl.disconnect}>Sign out and disconnect</button>}
        <Link className="text-link view-copies" href="/copy/activity">View your copies <ArrowRight size={15} /></Link>
        <p>Browser sign-in currently supports personal signatures from standard EVM accounts.</p>
      </section>
      <TradingAccountCard>
        {authenticated && account ? <TradingAccountPanel key={account + ":" + version} owner={account} version={version}
          planned={strategy?.allocationRaw} tradeLimit={strategy?.tradeLimitRaw} copying={hasExecution} canStop={Boolean(strategy && strategy.status !== "stopped")}
          stopping={busy} onStop={() => lifecycle("stop")} onSessionExpired={expireAccountSession} /> :
          walletControl.restoring || walletControl.sessionStatus === "checking" ? <p role="status">Checking account access…</p> :
            <p>Sign in to view balances, permissions and transactions.</p>}
      </TradingAccountCard>
    </div>}
  </>;
}
