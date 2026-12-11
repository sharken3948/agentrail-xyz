import { after } from "next/server";
import { erc20Abi } from "viem";
import { settlement } from "@/lib/b20/venues";
import { copyReleaseAssets, copyReleaseMarket, deployedCopyPolicy } from "@/lib/b20/copy-release";
import { createBaseRpc } from "@/lib/base/rpc";
import { mediaType, readInputs } from "@/lib/http/bounded-request";
import { parseAgentId } from "@/lib/identity/registry";
import { copyStorageAllowed, usWalletBlock } from "@/lib/storage/deployment";
import { deployment, pilot } from "@/lib/storage/runtime";
import { publicIngressAllowed } from "@/lib/storage/request-boundary";
import { parseBaseAddress } from "@/lib/wallets/model";
import { TradingAccountError } from "@/lib/copy-trading/accounts";
import { policyIsOnlyExtraOwner, prepareFunding } from "@/lib/copy-trading/account-funding";
import { allocationOverPilotMessage, allocationWithinPilot, isDemoAgent, lastSourceTradeAt, waitTexts } from "@/lib/copy-trading/copy-guide";
import { prepareTrader } from "@/lib/copy-trading/trader-prepare";
import { walletSnapshot } from "@/lib/performance/local-snapshot";
import { copyableTrader, nvdaTradesOnRecord } from "@/lib/copy-trading/copyable";
import { monitorClient } from "@/lib/copy-trading/monitor";
import { cookieName } from "@/lib/copy-trading/auth";
import { activationReason, executionBusy, fundingDisabledReason, parseAllocation, reviewQuote } from "@/lib/copy-trading/model";
import { proveRealizedCopyPnl } from "@/lib/copy-trading/pnl";
import { accountAdmission, authAdmission, copyAuth, copyJournal, eligibleTrader, frontAdmission, getMonitor, ownerReceipts, workerLifecycle, refreshCopySource, reviewCopySignal, strategies, tradingAccounts, userAdmission } from "@/lib/copy-trading/runtime";
import { copyWebEnabled, copyWorkerIdentity, queueOwnerExecution } from "@/lib/copy-trading/worker-lifecycle";
import { liveGrant, ownerGrantView, prepareOwnerPolicy, readOwnerPolicy } from "@/lib/copy-trading/owner-policy";
import type { StrategyRecord } from "@/lib/copy-trading/model";
import type { TradingAccount } from "@/lib/copy-trading/account-model";
import { traderDirectory } from "@/lib/copy-trading/traders";
import { finalityLevel } from "@/lib/copy-trading/finality";
import { describeRouteError } from "@/lib/copy-trading/route-errors";

export const maxDuration = 25;
const walletFunding = copyWebEnabled(deployment);

async function strategyView(wallet: string, record: StrategyRecord | null, browser: boolean) {
  const identity = copyWorkerIdentity();
  const workerReady = Boolean(browser && walletFunding && identity && await workerLifecycle.ready(identity));
  const workerCapacityFull = workerReady && await workerLifecycle.full(wallet as `0x${string}`);
  const source = record?.strategy.trader ? await getMonitor(record.strategy.trader).catch(() => null) : null;
  return { wallet, strategy: record?.strategy ?? null, execution: record?.execution ?? null, workerReady, workerCapacityFull,
    lastSourceTradeAt: lastSourceTradeAt(source?.trades), finalityLevel: finalityLevel(),
    // From the monitor row already read above: Start needs "checked", so the page can say why before the click.
    sourceStatus: source?.status ?? null,
    liveTrading: workerReady && record?.execution?.status === "running" && record.execution.expiresAt > Date.now(),
    storage: pilot.mode };
}

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const reply = (body: unknown, status = 200, extra?: Record<string, string>) => Response.json(body, { status, headers: { ...headers, ...extra } });
const fail = (status: number, error: string, extra?: Record<string, string>) => reply({ error }, status, extra);
// Start failures carry a stable code so the page can explain them in plain words next to the Start button.
const startFail = (status: number, error: string, code: string) => reply({ error, code }, status);
const limited = (retry: number) => fail(429, "Request limit reached. Try again shortly.", { "Retry-After": String(retry) });
const usTradingBlock = "Trading is not available in the US.";
const capacityFull = "All copy slots are in use. Try again when a running strategy stops or its grant expires.";
const regionBlocked = (request: Request) => usWalletBlock(request.headers.get("x-vercel-ip-country"));
const clearSessionCookie = () => cookieName + "=; Path=/api/v1/copy; HttpOnly; SameSite=Strict; Max-Age=0" +
  (deployment.kind === "hosted" ? "; Secure" : "");

function context(request: Request) {
  const host = request.headers.get("host") ?? "";
  const origin = deployment.kind === "hosted" ? deployment.origin : "http://" + host;
  if (!publicIngressAllowed(request.headers, deployment) || deployment.kind === "local" &&
      !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return null;
  const provided = request.headers.get("origin");
  if (provided !== null && provided !== origin) return null;
  const authorization = request.headers.get("authorization");
  const cookie = (request.headers.get("cookie") ?? "").split(";").map(value => value.trim())
    .filter(value => value.startsWith(cookieName + "="));
  if (authorization !== null && !/^Bearer [a-f0-9]{64}$/.test(authorization) || cookie.length > 1) return null;
  const channel = authorization !== null || provided === null && cookie.length === 0 ? "agent" : "browser";
  const token = authorization?.slice(7) ?? (channel === "browser" ? cookie[0]?.slice(cookieName.length + 1) : undefined);
  return { origin, provided, channel, token } as const;
}

async function respond(request: Request, resource: string) {
  if (resource === "fund") return fail(409, fundingDisabledReason);
  if (resource === "activate" || resource === "withdraw" || resource === "revoke") {
    return fail(409, activationReason);
  }
  if (!copyStorageAllowed(deployment)) return fail(503, "Copy Trading requires the approved isolated database.");
  const access = context(request);
  if (!access) return fail(403, "Use the Agentrail origin and a valid session.");
  const front = await frontAdmission();
  if (!front.release) return limited(front.retry);
  try {
    if (request.method === "POST" && (resource === "challenge" || resource === "session")) {
      if (regionBlocked(request)) return fail(451, usTradingBlock);
      const slot = await authAdmission();
      if (!slot.release) return limited(slot.retry);
      try {
        const data = await body(request);
        const channel = data?.channel;
        if (channel !== "browser" && channel !== "agent" || (channel === "browser" && access.provided !== access.origin) ||
            (channel === "agent" && access.provided !== null)) return fail(400, "Choose a valid sign-in channel.");
        if (resource === "challenge") {
          const wallet = parseBaseAddress(data?.wallet);
          if (!wallet) return fail(400, "Enter a valid Base wallet address.");
          return reply(await copyAuth.challenge(wallet, access.origin, channel));
        }
        const session = await copyAuth.verify(data?.nonce, data?.signature, access.origin, channel);
        if (!session) return fail(401, "Wallet signature invalid, expired or already used. Request a new challenge.");
        if (channel === "agent") return reply(session);
        const security = deployment.kind === "hosted" ? "; Secure" : "";
        return reply({ wallet: session.wallet, expiresIn: session.expiresIn }, 200, {
          "Set-Cookie": cookieName + "=" + session.token + "; Path=/api/v1/copy; HttpOnly; SameSite=Strict; Max-Age=" + session.expiresIn + security,
        });
      } finally { await slot.release().catch(() => {}); }
    }

    if (request.method === "POST" && access.channel === "browser" && access.provided !== access.origin) {
      return fail(403, "Use the Agentrail origin.");
    }
    // A same-origin browser can clear its own cookie after the wallet disconnects or changes.
    if (request.method === "POST" && resource === "logout" && access.channel === "browser") {
      if (access.token) await copyAuth.revoke(access.token, access.channel);
      return reply({ ok: true }, 200, { "Set-Cookie": clearSessionCookie() });
    }
    if (!access.token) return reply({ error: "Sign in with your wallet to continue.", code: "wallet-session-required" }, 401);
    const session = await copyAuth.read(access.token, access.channel);
    if (!session) return reply({ error: "Your session expired. Sign in again.", code: "wallet-session-expired" }, 401);
    const wallet = request.headers.get("x-agentrail-wallet");
    if (access.channel === "browser" && (request.method === "POST" || resource === "account" || resource === "session" || wallet !== null) &&
        wallet?.toLowerCase() !== session.wallet.toLowerCase()) {
      return reply({ error: "Your connected wallet and session differ. Sign in again.", code: "wallet-session-mismatch" }, 409);
    }
    if (request.method === "GET" && resource === "session") {
      return access.channel === "browser" ? reply({ wallet: session.wallet }) : fail(403, "Use the connected wallet.");
    }
    const slot = await userAdmission(session.wallet);
    if (!slot.release) return limited(slot.retry);
    if (resource === "account") return await accountResponse(request, session.wallet, access.channel, slot.release);
    try {
      if (request.method === "POST" && resource === "logout") {
        await copyAuth.revoke(access.token, access.channel);
        return reply({ ok: true });
      }
      if (request.method === "GET") {
        // Only traders with at least one NVDAc trade on record are offered; the rest are counted, not listed.
        if (resource === "traders") return reply({ ...traderDirectory, traders: traderDirectory.traders.filter(trader => copyableTrader(trader.wallet)),
          notShownWithoutNvda: traderDirectory.traders.filter(trader => !copyableTrader(trader.wallet)).length,
          releaseMarket: { ...copyReleaseMarket, deployedPolicy: deployedCopyPolicy, assets: copyReleaseAssets } });
        if (resource === "trader-eligibility") {
          const trader = parseBaseAddress(new URL(request.url).searchParams.get("wallet"));
          if (!trader) return fail(400, "Choose a valid Base trader wallet.");
          return reply({ eligible: Boolean(await eligibleTrader(trader)), copyable: copyableTrader(trader, await getMonitor(trader)) });
        }
        const record = await strategies.read(session.wallet);
        if (resource === "strategy") return reply(await strategyView(session.wallet, record, access.channel === "browser"));
        if (resource === "review") {
          if (!record) return fail(409, "Save a strategy to review a trade.");
          if (executionBusy(record.execution)) return fail(409, "The copy worker handles this strategy’s review.");
          const source = await getMonitor(record.strategy.trader);
          const reviewed = await reviewCopySignal(session.wallet, record, source);
          const latest = await strategies.read(session.wallet);
          const previous = latest?.decisions?.[0];
          const decision = latest?.strategy.status === "monitoring" && previous?.revision === latest.strategy.revision
            ? reviewed?.id === previous.id ? reviewed : previous : null;
          const checked = decision && await getMonitor(decision.trader);
          const trade = checked && checked.status === "checked" ? checked.trades.find(item =>
            item.hash === decision.hash && item.logIndex === decision.logIndex && item.block === decision.block) : undefined;
          const review = reviewQuote(decision, trade?.timestamp, Date.now());
          return reply({ mode: "review-only", trade, decision: decision && { ...decision, quote: review.quote ?? undefined }, ...review });
        }
        if (resource === "activity") {
          const monitoring = record?.strategy.status === "monitoring";
          const decisions = record?.decisions ?? [];
          const [orders, source] = await Promise.all([
            copyJournal.statuses(session.wallet, decisions.slice(0, 8).filter(item => item.status === "eligible").map(item => item.id)),
            monitoring && record ? getMonitor(record.strategy.trader) : null,
          ]);
          return reply({ wallet: session.wallet, activity: record?.activity ?? [], decisions, orders,
            copiedTrades: orders.filter(order => order.settlement !== null), source });
        }
        if (resource === "positions") {
          const budget = await accountAdmission();
          if (!budget.release) return limited(budget.retry);
          try {
            const client = createBaseRpc(AbortSignal.timeout(5_000));
            if (await client.getChainId() !== 8453) throw new Error("Wrong network.");
            const mapped = await tradingAccounts.read(session.wallet);
            if (mapped) {
              const fills = copyJournal.confirmed(session.wallet, (record?.decisions ?? []).slice(0, 8)
                .filter(item => item.status === "eligible").map(item => item.id));
              const [view, inventory, realizedPnl] = await Promise.all([
                tradingAccounts.view(session.wallet, record?.strategy.allocationRaw, client),
                tradingAccounts.positions(session.wallet, client).catch(() => null),
                fills.then(orders => proveRealizedCopyPnl(client, mapped.account.address, orders)).catch(() => []),
              ]);
              return reply({ wallet: session.wallet, primaryUsdcRaw: view.snapshot?.primaryUsdcRaw ?? null,
                tradingAccount: view.account, accountSnapshot: view.snapshot, positions: inventory?.positions ?? [],
                positionBlock: inventory?.block ?? null, realizedPnl });
            }
            const balance = await client.readContract({ address: settlement.address, abi: erc20Abi,
              functionName: "balanceOf", args: [session.wallet], blockTag: "safe" });
            return reply({ wallet: session.wallet, primaryUsdcRaw: String(balance), tradingAccount: null, positions: [] });
          } catch {
            return reply({ wallet: session.wallet, primaryUsdcRaw: null, tradingAccount: null, positions: [], balanceStatus: "unavailable" });
          } finally { await budget.release().catch(() => {}); }
        }
      }
      if (request.method === "POST" && resource === "strategy") {
        const data = await body(request);
        if (!data || !Number.isSafeInteger(data.revision) || (data.revision as number) < 0) return fail(400, "A valid strategy revision is required.");
        const revision = data.revision as number;
        if (typeof data.action === "string") {
          if (Object.keys(data).some(key => key !== "revision" && key !== "action")) return fail(400, "Unsupported lifecycle fields.");
          if (data.action === "start") {
            if (regionBlocked(request)) return fail(451, usTradingBlock);
            if (access.channel !== "browser") return fail(403, "Start copying from the connected wallet.");
            return await startCopy(session.wallet, revision);
          }
          if (!["monitor", "pause", "stop"].includes(data.action)) return fail(400, "Unsupported strategy action.");
          const record = await strategies.change(session.wallet, { action: data.action, revision });
          return record ? reply(await strategyView(session.wallet, record, access.channel === "browser")) :
            fail(409, "Strategy changed or the action is unavailable. Refresh and try again.");
        }
        if (Object.keys(data).some(key => !["revision", "trader", "allocation", "tradeLimit"].includes(key))) return fail(400, "Unsupported strategy fields.");
        const trader = parseBaseAddress(data.trader);
        const limits = parseAllocation(data.allocation, data.tradeLimit);
        if (!trader || !limits || trader.toLowerCase() === session.wallet.toLowerCase()) {
          return fail(400, "Choose a different trader and positive amounts. The trade limit must fit within an allocation of up to 2 USDC.");
        }
        if (!allocationWithinPilot(limits.allocationRaw)) return fail(400, allocationOverPilotMessage);
        if (!await eligibleTrader(trader)) return fail(422, "Choose a wallet with verified ERC-8004 B20 trades.");
        const record = await strategies.change(session.wallet, { settings: { trader: trader.toLowerCase(), ...limits }, revision });
        return record ? reply(await strategyView(session.wallet, record, access.channel === "browser")) :
          fail(409, "Strategy changed. Refresh and try again.");
      }
      if (request.method === "POST" && resource === "monitor") {
        const data = await body(request);
        const target = parseBaseAddress(data?.wallet);
        if (!target) return fail(400, "Choose a Base wallet.");
        if (target.toLowerCase() === session.wallet.toLowerCase()) return fail(400, "Choose a different source wallet.");
        const supplied = parseAgentId(data?.agentId);
        const registrationBlock = data?.registrationBlock;
        if (registrationBlock !== undefined && (typeof registrationBlock !== "string" ||
            !/^[0-9]{1,14}$/.test(registrationBlock) || supplied === null)) {
          return fail(400, "Supply the ERC-8004 agent ID and registration block number as decimal strings.");
        }
        const record = await strategies.read(session.wallet);
        const eligible = await eligibleTrader(target);
        const current = await getMonitor(target);
        const id = current?.agentId ?? (supplied ?? undefined)?.toString() ?? eligible?.agentIds[0];
        if (!id || !eligible && supplied === null ||
            eligible && (!record || record.strategy.trader !== target.toLowerCase() || !(record.strategy.status === "monitoring" ||
              // Prepare before Start checks the saved trader without setting the strategy to monitoring, which would block the grant.
              data?.prepare === true && (record.strategy.status === "draft" || record.strategy.status === "paused")))) {
          return fail(409, "Start monitoring this trader in My Copy Trading, or supply the ERC-8004 ID for a new wallet.");
        }
        if (data?.prepare === true) {
          // Prepare before Start: only Explore snapshot traders and the demo agent, one guarded scan, never an arbitrary wallet.
          if (supplied !== null || registrationBlock !== undefined) return fail(400, "Prepare takes only a listed trader wallet.");
          const snapshot = walletSnapshot.lookup(target)?.performance?.trades;
          const listed = Boolean(snapshot?.length) || isDemoAgent(target);
          const nvdaTrades = nvdaTradesOnRecord(target, current);
          const prepared = await prepareTrader(pilot.store, target, { listed, nvdaTrades, current,
            scan: () => refreshCopySource(target, id, current) });
          return reply({ prepare: { code: prepared.code, ...(prepared.retryAt && { retryAt: prepared.retryAt }), ...(prepared.cached && { cached: true }) },
            sourceStatus: prepared.monitor?.status ?? current?.status ?? null });
        }
        try {
          const result = await refreshCopySource(target, id, current, false,
            registrationBlock === undefined ? undefined : BigInt(registrationBlock));
          if (result.status === "rate-limited") return limited(result.retry);
          if (result.status === "unavailable") return fail(503, "Base monitoring provider unavailable.");
          if (result.status === "invalid-registration") return fail(409, waitTexts(finalityLevel()).invalidRegistration);
          return "monitor" in result && result.monitor !== undefined ? reply(result) : fail(409, "No coverage was published. Base evidence was incomplete or the registered wallet did not match.");
        } catch {
          return fail(503, "Base monitoring is temporarily unavailable. Your last verified checkpoint was kept.");
        }
      }
      return fail(404, "Unknown copy trading resource.");
    } finally { await slot.release().catch(() => {}); }
  } catch {
    return fail(503, "Copy Trading is temporarily unavailable. Try again.");
  } finally { await front.release().catch(() => {}); }
}

async function startCopy(owner: NonNullable<ReturnType<typeof parseBaseAddress>>, revision: number) {
  const identity = copyWorkerIdentity();
  if (!walletFunding || !identity || !await workerLifecycle.ready(identity)) return startFail(409, "The verified copy worker is unavailable.", "worker-unavailable");
  const budget = await accountAdmission();
  if (!budget.release) return limited(budget.retry);
  try {
    const [record, bound] = await Promise.all([strategies.read(owner), tradingAccounts.read(owner)]);
    if (!record || record.strategy.revision !== revision || !bound || executionBusy(record.execution)) {
      return startFail(409, "Verify your trading account and refresh the saved strategy.", "strategy-changed");
    }
    const source = parseBaseAddress(record.strategy.trader);
    if (!source || !await eligibleTrader(source) || (await getMonitor(source))?.status !== "checked") {
      return startFail(409, "Check source activity before starting Copy Trading.", "source-unchecked");
    }
    const signal = AbortSignal.timeout(10_000);
    const rpc = monitorClient(signal) ?? createBaseRpc(signal);
    const instant = finalityLevel() === "latest";
    // Finalized mode compares the latest and finalized grant. Latest mode (beta) settles at the latest block.
    const [latest, finalized] = await Promise.all([readOwnerPolicy(rpc, bound.account),
      instant ? null : readOwnerPolicy(rpc, bound.account, "finalized")]);
    const grant = liveGrant(latest, record.strategy);
    if ((finalized && grant.grantVersion !== liveGrant(finalized, record.strategy).grantVersion) ||
        BigInt(latest.snapshot.balanceRaw) < BigInt(record.strategy.allocationRaw)) {
      return startFail(409, instant ? "Wait for the grant transaction to confirm and fund the saved USDC allocation before starting."
        : "Wait for the grant to finalize and fund the saved USDC allocation before starting.", "fund-or-grant-pending");
    }
    // The fee was paid in the grant batch. Start only for a settled grant prepared here with its fee.
    // Reconcile pending receipts here, so Start never depends on the browser having polled them first.
    await ownerReceipts.refresh(owner, rpc).catch(() => true);
    const [, expiry, perOrder, total] = latest.grant;
    if (!await ownerReceipts.paidGrant(owner, { expiry: BigInt(expiry), perOrder: BigInt(perOrder), total: BigInt(total) })) {
      return startFail(409, instant ? "Authorize NVDAc copying here, with its execution fee, and wait for the grant transaction to confirm before starting."
        : "Authorize NVDAc copying here, with its execution fee, and wait for Base finality before starting.", "grant-unpaid");
    }
    if (await workerLifecycle.full(owner)) return reply({ error: capacityFull, code: "worker-capacity-full" }, 409);
    const started = await queueOwnerExecution(workerLifecycle, strategies, owner, revision, grant);
    if (!started) return startFail(409, "The strategy changed, is already queued, or the worker is at capacity.", "start-conflict");
    return reply(await strategyView(owner, started, true), 202);
  } catch (error) {
    if (error instanceof TradingAccountError) return fail(error.status, error.message);
    throw error;
  } finally { await budget.release().catch(() => {}); }
}

async function accountResponse(request: Request, owner: NonNullable<ReturnType<typeof parseBaseAddress>>,
  channel: "browser" | "agent", releaseUser: () => Promise<void>) {
  let releaseAccount: (() => Promise<void>) | undefined;
  let releaseScheduled = false;
  const release = async () => { await Promise.allSettled([releaseUser(), releaseAccount?.()]); };
  try {
    if (request.method === "POST" && channel !== "browser") return fail(403, "Use the connected wallet for account management.");
    const mode = request.method === "GET" ? new URL(request.url).searchParams.get("view") : null;
    if (mode === "history") return reply({ wallet: owner, receipts: await ownerReceipts.list(owner) });
    const slot = await accountAdmission();
    if (!slot.release) return limited(slot.retry);
    releaseAccount = slot.release;
    const signal = AbortSignal.timeout(8_000);
    const rpc = monitorClient(signal) ?? createBaseRpc(signal);
    if (request.method === "GET") {
      if (mode === "details") {
        const bound = await tradingAccounts.read(owner);
        return reply({ wallet: owner, ...await accountDetails(bound?.account, rpc) });
      }
      const strategy = await strategies.read(owner);
      const view = await tradingAccounts.view(owner, strategy?.strategy.allocationRaw, rpc, true);
      if (mode === "summary") return reply({ ...view, walletFunding });
      const owned = view.snapshot?.state === "owner-only" || view.snapshot?.state === "additional-owners";
      return reply({ ...view, walletFunding, ...await accountDetails(owned ? view.account ?? undefined : undefined, rpc) });
    }
    const data = await body(request);
    if (!data || Object.keys(data).some(key => !["action", "input", "confirmed"].includes(key))) {
      return fail(400, "Use the connected wallet’s trading account and supported fields.");
    }
    const { action, input, confirmed } = data;
    if (action === "fund" && !walletFunding) return fail(409, fundingDisabledReason);
    if (action === "track" && confirmed === undefined) return reply({ wallet: owner, receipt: await ownerReceipts.track(owner, input, rpc) });
    if (action === "check-receipts" && input === undefined && confirmed === undefined) {
      const unavailable = await ownerReceipts.refresh(owner, rpc);
      return reply({ wallet: owner, receipts: await ownerReceipts.list(owner), unavailable });
    }
    if (action === "bind" && input === undefined && confirmed === undefined) {
      return reply({ wallet: owner, account: await tradingAccounts.bind(owner, rpc) });
    }
    if (action === "check-funding" && confirmed === undefined) {
      return reply({ wallet: owner, funding: await tradingAccounts.verifyFunding(owner, input, rpc) });
    }
    if (typeof action === "string" && ["setup", "fund", "withdraw", "withdraw-nvdac", "revoke", "grant", "revoke-grant"].includes(action)) {
      if ((action === "fund" || action === "grant") && regionBlocked(request)) return fail(451, usTradingBlock);
      if (confirmed !== true) return fail(400, "Confirm the wallet transaction review.");
      if (action === "grant" || action === "revoke-grant") {
        const bound = await tradingAccounts.read(owner);
        if (!bound) return fail(409, "Create your trading account record first.");
        const record = action === "grant" ? await strategies.read(owner) : null;
        const identity = copyWorkerIdentity();
        if (action === "grant" && (!walletFunding || !identity || !await workerLifecycle.ready(identity) || executionBusy(record?.execution))) {
          return fail(409, "Grant preparation requires an available verified worker and a stopped strategy.");
        }
        const prepared = await prepareOwnerPolicy(rpc, bound.account, action, record?.strategy, input);
        return reply({ wallet: owner, request: await ownerReceipts.remember(owner, prepared) });
      }
      let prepared;
      if (action === "fund") {
        const bound = await tradingAccounts.read(owner);
        if (!bound) return fail(409, "Create your trading account record first.");
        prepared = await prepareFunding(rpc, bound.account, input);
      } else prepared = await tradingAccounts.prepare(owner, rpc, action, input);
      const response = reply({ wallet: owner, request: await ownerReceipts.remember(owner, prepared) });
      if (deployment.kind === "hosted" && (action === "fund" || action === "withdraw" || action === "withdraw-nvdac")) {
        // The request is already journaled. Release admission leases after the response reaches the browser.
        after(release);
        releaseScheduled = true;
      }
      return response;
    }
    return fail(400, "Unsupported account action.");
  } catch (error) {
    if (error instanceof TradingAccountError) return fail(error.status, error.message);
    if (request.method === "GET") console.error("Copy account read failed", describeRouteError(error));
    return fail(503, "Base could not verify this account action. No transaction was requested.");
  } finally { if (!releaseScheduled) await release(); }

  async function accountDetails(account: TradingAccount | undefined, rpc: ReturnType<typeof createBaseRpc>) {
    const identity = copyWorkerIdentity();
    const [grant, receipts, workerReady, policyOnlyOwner] = await Promise.all([
      account ? ownerGrantView(rpc, account).catch(() => ({ state: "unavailable", installed: false } as const)) : undefined,
      ownerReceipts.list(owner),
      walletFunding && identity ? workerLifecycle.ready(identity) : false,
      account ? policyIsOnlyExtraOwner(rpc, account) : false,
    ]);
    return { grant, receipts, copyGrantEnabled: workerReady, policyOnlyOwner, finalityLevel: finalityLevel() };
  }
}

async function body(request: Request) {
  if (mediaType(request) !== "application/json") return null;
  const data = await readInputs(request, 2_048, 1500);
  return "value" in data && data.value && typeof data.value === "object" && !Array.isArray(data.value) ?
    data.value as Record<string, unknown> : null;
}

type Params = { params: Promise<{ resource: string }> };
export async function GET(request: Request, { params }: Params) { return respond(request, (await params).resource); }
export async function POST(request: Request, { params }: Params) { return respond(request, (await params).resource); }
export function HEAD() { return new Response(null, { status: 405, headers }); }
