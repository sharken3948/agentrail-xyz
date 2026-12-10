"use client";

import { useEffect, useRef, useState } from "react";
import { formatUnits, numberToHex, type Address, type EIP1193Provider, type Hash } from "viem";
import type { CopyOrder, CopyQuote } from "@/lib/performance/copy-plan";
import { reviewedCopyTransaction } from "@/lib/performance/copy-review";
import { parseBaseAddress } from "@/lib/wallets/model";
import { baseChain, injectedWallet, useCopyWallet } from "./copy-wallet";
const amount = (raw: string, decimals = 6) => formatUnits(BigInt(raw), decimals);

export function BudgetInput({ value, onChange, disabled }: { value: string; onChange(value: string): void; disabled?: boolean }) {
  return <fieldset className="copy-budget" disabled={disabled}>
    <label>USDC budget
      <span className="search-field"><input value={value} inputMode="decimal" autoComplete="off"
        onChange={event => onChange(event.target.value)} placeholder="Enter amount" required /></span>
    </label>
    <div className="copy-controls" aria-label="USDC presets">
      {["25", "50", "100", "250"].map(preset => <button key={preset} className="secondary" type="button"
        aria-pressed={value === preset} onClick={() => onChange(preset)}>{preset}</button>)}
    </div>
  </fieldset>;
}

function copySubmissionKey(account: string, order: CopyOrder) {
  return "agentrail:copy:v1:" + account.toLowerCase() + ":" + order.wallet.toLowerCase() + ":" +
    (order.tradeHash ?? order.token.toLowerCase());
}

type Submission = { kind: "swap" | "approve"; hash?: Hash };

async function priorSubmission(provider: EIP1193Provider, key: string, account: Address, follow: boolean) {
  const saved = localStorage.getItem(key);
  if (!saved) return;
  const submission = JSON.parse(saved) as Submission;
  if (!submission.hash) throw new Error("A previous wallet request has an unknown outcome. Check your wallet before submitting again.");
  const receipt = await provider.request({ method: "eth_getTransactionReceipt", params: [submission.hash] });
  if (!receipt) throw new Error("The previous transaction is awaiting confirmation. Check its status in your wallet.");
  if (receipt.transactionHash.toLowerCase() !== submission.hash.toLowerCase() ||
      parseBaseAddress(receipt.from) !== account) throw new Error("The previous transaction receipt could not be verified.");
  if (receipt.status === "0x1" && submission.kind === "swap" && follow) {
    throw new Error("This source trade has already been copied by this wallet in this browser.");
  }
  if (receipt.status !== "0x0" && receipt.status !== "0x1") throw new Error("The previous transaction status could not be verified.");
}

export function CopyOrderPanel({ order, symbol }: { order: CopyOrder; symbol: string }) {
  const { wallet, readWallet, revision } = useCopyWallet();
  const { account, chainId, version } = wallet;
  const isBase = chainId === baseChain;
  const [review, setReview] = useState<{ quote: CopyQuote; version: number } | null>(null);
  const quote = review?.version === version ? review.quote : null;
  const [expired, setExpired] = useState(false);
  const [message, setMessage] = useState("");
  const [submitted, setSubmitted] = useState<{ hash: Hash; kind: Submission["kind"] } | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  useEffect(() => {
    if (!quote) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, quote.expiresAt * 1000 - Date.now()));
    return () => clearTimeout(timer);
  }, [quote]);

  async function perform(task: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setMessage("");
    try { await task(); }
    catch (error) { setMessage(error instanceof Error ? error.message : "The wallet request failed."); }
    finally { running.current = false; setBusy(false); }
  }

  async function loadQuote() {
    setReview(null);
    const requestedRevision = revision.current;
    const provider = injectedWallet();
    const current = await readWallet(provider);
    if (requestedRevision !== revision.current) throw new Error("Wallet changed. Request a fresh quote.");
    if (provider && current.chainId === baseChain && current.account) {
      await priorSubmission(provider, copySubmissionKey(current.account, order), current.account, Boolean(order.tradeHash));
    }
    const params = new URLSearchParams({ wallet: order.wallet, token: order.token, amountRaw: order.amountRaw });
    if (order.tradeHash) {
      params.set("tradeHash", order.tradeHash);
      params.set("side", order.side);
    }
    if (current.chainId === baseChain && current.account) params.set("follower", current.account);
    const response = await fetch("/api/v1/b20/copy-quote?" + params, {
      cache: "no-store", signal: AbortSignal.timeout(20_000),
    });
    const body: { quote?: CopyQuote; error?: string } = await response.json();
    if (!response.ok || !body.quote || body.quote.usdcRaw !== order.amountRaw || body.quote.side !== order.side) {
      throw new Error(body.error ?? "The execution quote could not be verified.");
    }
    if (requestedRevision !== revision.current) throw new Error("Wallet changed. Request a fresh quote.");
    setExpired(body.quote.expiresAt * 1000 <= Date.now());
    setReview({ quote: body.quote, version: requestedRevision });
  }

  async function requestApproval() {
    const provider = injectedWallet();
    const action = quote?.action;
    if (!provider || !quote || !action || !account || !isBase) throw new Error("Connect your wallet on Base.");
    if (!navigator.locks) throw new Error("This browser cannot safely coordinate wallet requests across tabs. Open the page in a current wallet browser.");
    const transaction = reviewedCopyTransaction(order, quote, account);
    if (!transaction) throw new Error("The transaction did not match the reviewed quote. Request a fresh quote.");
    const { kind } = action;
    const requestedRevision = version;
    const key = copySubmissionKey(account, order);
    await navigator.locks.request("agentrail:copy:" + account.toLowerCase(), { ifAvailable: true }, async lock => {
      if (!lock) throw new Error("Another copy request is open for this wallet.");
      async function validateWallet() {
        if (Date.now() >= quote!.expiresAt * 1000) throw new Error("This quote expired. Request a fresh quote.");
        const current = await readWallet(provider);
        if (requestedRevision !== revision.current || current.chainId !== baseChain || current.account !== account) throw new Error("Wallet or chain changed. Request a fresh quote.");
      }
      await validateWallet();
      await priorSubmission(provider, key, account, Boolean(order.tradeHash));
      const block = await provider.request({ method: "eth_getBlockByNumber", params: [numberToHex(quote.block), false] });
      if (block?.hash?.toLowerCase() !== quote.blockHash.toLowerCase()) throw new Error("The quoted Base block changed. Request a fresh quote.");
      const { from, to, data, value, gas, maxFeePerGas, maxPriorityFeePerGas } = transaction;
      let result;
      try {
        result = await provider.request({ method: "eth_call", params: [{ from, to, data, value, gas, maxFeePerGas, maxPriorityFeePerGas }, "latest"] });
        if (!/^0x[0-9a-fA-F]{64}$/.test(result)) throw new Error("Invalid simulation result");
        const calculated = BigInt(result);
        const limit = BigInt(quote.tokenLimitRaw);
        if (kind === "approve" ? calculated !== BigInt(1) :
          quote.side === "BUY" ? calculated < limit : calculated <= BigInt(0) || calculated > limit) {
          throw new Error("Simulation outside limit");
        }
      } catch { throw new Error("The latest wallet simulation failed. Request a fresh quote."); }
      await validateWallet();
      localStorage.setItem(key, JSON.stringify({ kind } satisfies Submission));
      setReview(null);
      let hash: Hash;
      try {
        hash = await provider.request({ method: "eth_sendTransaction", params: [transaction] });
      } catch (error) {
        if ((error as { code?: number }).code === 4001) {
          localStorage.removeItem(key);
          throw new Error("Wallet request declined. Request a fresh quote to try again.");
        }
        throw new Error("The wallet request outcome is unknown. Check your wallet before retrying.");
      }
      if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("The wallet returned no verifiable transaction hash.");
      localStorage.setItem(key, JSON.stringify({ kind, hash } satisfies Submission));
      setSubmitted({ kind, hash });
    });
  }

  return <div className="copy-order">
    <div className="copy-controls">
      {account && isBase ? <span title={account}>{account.slice(0, 8)}…{account.slice(-4)} · Base</span>
        : <a className="text-link" href="#copy-wallet">{account ? "Switch your wallet to Base" : "Connect a wallet to check execution"}</a>}
      <button type="button" className="primary" disabled={busy} onClick={() => void perform(loadQuote)}>Get execution quote</button>
    </div>
    {busy && <p role="status">Checking wallet or quote…</p>}
    {message && <p className="identity-message" role="alert">{message}</p>}
    {submitted && <p role="status"><a className="text-link" href={`https://basescan.org/tx/${submitted.hash}`}>View submitted {submitted.kind === "approve" ? "approval" : "swap"} on BaseScan</a>.
      {submitted.kind === "approve" && " After confirmation, get a fresh quote to simulate the swap."}</p>}
    {quote && <div className="copy-quote">
      <p role="status">{expired ? "Quote expired. Get a fresh quote." : account && !isBase ? "Switch your wallet to Base to check execution." : quote.readiness}</p>
      <dl>
        <dt>{quote.side === "BUY" ? "USDC to spend" : "USDC to receive"}</dt><dd>{amount(quote.usdcRaw)} USDC</dd>
        <dt>{quote.side === "BUY" ? "Estimated tokens received" : "Estimated tokens sold"}</dt><dd>{amount(quote.tokenRaw, quote.tokenDecimals)} {symbol}</dd>
        <dt>{quote.side === "BUY" ? "Minimum received" : "Maximum sold"}</dt><dd>{amount(quote.tokenLimitRaw, quote.tokenDecimals)} {symbol}</dd>
        <dt>Quoted pool price movement · execution slippage limit</dt><dd>{quote.impactBps / 100}% · {quote.slippageBps / 100}%</dd>
        <dt>Quote expires</dt><dd><time dateTime={new Date(quote.expiresAt * 1000).toISOString()}>
          {new Date(quote.expiresAt * 1000).toISOString().slice(11, 19)} UTC</time></dd>
        <dt>Active pool liquidity</dt><dd>{quote.inRangeLiquidityRaw} raw liquidity units</dd>
        <dt>Verified route</dt><dd><a className="text-link" href={`https://basescan.org/address/${quote.pool}`}>Pool</a>{" · "}
          <a className="text-link" href={`https://basescan.org/address/${quote.router}`}>Router</a>{" · "}
          <a className="text-link" href={`https://basescan.org/block/${quote.block}`}>Block {quote.block}</a></dd>
      </dl>
      {!expired && (quote.simulation === "approval-simulated" || quote.simulation === "swap-simulated") &&
        <p>Simulation only. Wallet confirmation is required to submit a transaction.</p>}
      {quote.action?.kind === "approve" && !expired && <p>
        Approval grants this router an on-chain allowance. Any unused allowance stays until spent or revoked.
      </p>}
      {quote.action && !expired && isBase && <button type="button" className="primary" disabled={busy}
        onClick={() => void perform(requestApproval)}>{quote.action.kind === "approve" ? "Review token approval in wallet" : "Review swap in wallet"}</button>}
    </div>}
  </div>;
}
