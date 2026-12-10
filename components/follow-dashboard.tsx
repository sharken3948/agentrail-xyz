"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { formatUnits } from "viem";
import { allocateCopyBudget, parseUsdcBudget, tradeKey } from "@/lib/performance/copy-plan";
import {
  followListChanged, getFollowFeed, newlyAvailableTrades, readFollowList, writeFollowList,
  type FollowEntry, type FollowFeed, type FollowedTrade,
} from "@/lib/performance/follow-list";
import { BudgetInput, CopyOrderPanel } from "./copy-order";

type Plan = { budget: string; orders: ReturnType<typeof allocateCopyBudget<FollowedTrade>> };
const usd = (raw: string) => formatUnits(BigInt(raw), 6);
const walletLabel = (wallet: string) => `${wallet.slice(0, 10)}…${wallet.slice(-6)}`;

export function FollowDashboard() {
  const [entries, setEntries] = useState<FollowEntry[]>([]);
  const [feeds, setFeeds] = useState<FollowFeed[]>([]);
  const [budget, setBudget] = useState("");
  const [plan, setPlan] = useState<Plan | null>(null);
  const [selected, setSelected] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [planError, setPlanError] = useState("");
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    async function update() {
      setLoading(true);
      setError("");
      try {
        const list = readFollowList();
        const results: PromiseSettledResult<FollowFeed>[] = [];
        for (let offset = 0; offset < list.length && active; offset += 4) {
          results.push(...await Promise.allSettled(list.slice(offset, offset + 4).map(entry => getFollowFeed(entry.wallet))));
        }
        if (!active) return;
        setEntries(list);
        setFeeds(results.flatMap(row => row.status === "fulfilled" ? [row.value] : []));
        if (results.some(row => row.status === "rejected")) setError("Some followed activity could not be loaded. Check again to retry.");
      } catch {
        if (active) setError("The follow list could not be read from this browser.");
      } finally { if (active) setLoading(false); }
    }
    void update();
    const changed = () => {
      setPlan(null);
      setRevision(value => value + 1);
    };
    window.addEventListener(followListChanged, changed);
    const storageChanged = (event: StorageEvent) => {
      if (!event.key || event.key.startsWith("agentrail:followed-agents:")) changed();
    };
    window.addEventListener("storage", storageChanged);
    return () => {
      active = false;
      window.removeEventListener(followListChanged, changed);
      window.removeEventListener("storage", storageChanged);
    };
  }, [revision]);

  const fresh = entries.flatMap(entry => {
    const feed = feeds.find(row => row.wallet === entry.wallet);
    return feed ? newlyAvailableTrades(entry, feed) : [];
  }).sort((a, b) => b.block - a.block || tradeKey(a).localeCompare(tradeKey(b)));
  const selectedOrder = plan?.orders.find(row => tradeKey(row.trade) === selected);

  function prepare(event: FormEvent) {
    event.preventDefault();
    const raw = parseUsdcBudget(budget);
    if (raw === null) {
      setPlanError("Enter a positive USDC budget with up to six decimal places.");
      return;
    }
    const orders = allocateCopyBudget(fresh, raw);
    const first = orders.find(row => row.allocatedRaw !== "0");
    if (!first) {
      setPlanError("This budget is too small to allocate to the available trades.");
      return;
    }
    setPlanError("");
    setSelected(tradeKey(first.trade));
    setPlan({ orders, budget: String(raw) });
  }

  function unfollow(wallet: string) {
    try { writeFollowList(readFollowList().filter(entry => entry.wallet !== wallet)); }
    catch { setError("Could not update your follow list. Try again."); }
  }

  return <div className="stack">
    <section className="panel standalone identity-panel" aria-labelledby="followed-activity-title">
      <h2 id="followed-activity-title">Followed agents</h2>
      <div className="copy-controls">
        <button type="button" className="secondary" disabled={loading} onClick={() => {
          setPlan(null);
          setRevision(value => value + 1);
        }}>Check for new verified trades</button>
        <Link className="text-link" href="/leaderboard">Find verified wallets</Link>
      </div>
      {loading && <p role="status">Loading verified activity…</p>}
      {error && <p className="identity-message" role="alert">{error}</p>}
      {!loading && !error && entries.length === 0 && <p>Follow an agent from its verified wallet profile to see activity here.</p>}
      {entries.map(entry => {
        const feed = feeds.find(row => row.wallet === entry.wallet);
        const baseline = new Set(entry.baseline);
        return <div className="follow-entry" key={entry.wallet}>
          <div className="copy-controls">
            <Link className="text-link" title={entry.wallet} href={`/wallets?wallet=${entry.wallet}`}>{walletLabel(entry.wallet)}</Link>
            <button type="button" className="secondary" onClick={() => unfollow(entry.wallet)} aria-label={`Unfollow ${entry.wallet}`}>Unfollow</button>
          </div>
          {feed ? (feed.trades.length ? <ul className="follow-trades">
            {feed.trades.slice(0, 5).map(trade => <li key={trade.hash}>
              <strong>{trade.side} {trade.symbol}</strong> · {usd(trade.settledUsdcRaw)} USDC ·{" "}
              <a className="text-link" href={`https://basescan.org/tx/${trade.hash}`}>Block {trade.block.toLocaleString("en-US")}</a>
              {!baseline.has(trade.hash) && " · Since you followed"}
            </li>)}
          </ul> : <p>No verified trades available.</p>) : !loading && <p>Verified activity is unavailable for this wallet.</p>}
        </div>;
      })}
    </section>

    <section className="panel standalone identity-panel" aria-labelledby="follow-copy-title">
      <h2 id="follow-copy-title">Follow &amp; Copy</h2>
      <p>Allocate one USDC budget across trades published since you followed each agent. Each allocation is proportional to the source trade’s settled USDC.</p>
      <p>BUY allocations limit USDC spending. SELL allocations target USDC proceeds from tokens your wallet already holds. Network fees are paid in Base ETH.</p>
      {loading ? <p>Checking available activity…</p> : fresh.length === 0 ? <p>No newly available verified trades to copy.</p>
        : !plan ? <form className="copy-form" onSubmit={prepare}>
          <p>{fresh.length} newly available verified {fresh.length === 1 ? "trade" : "trades"}.</p>
          <BudgetInput value={budget} onChange={setBudget} />
          <button className="primary" type="submit">Prepare copy trades</button>
        </form> : <>
          <p>Plan budget {usd(plan.budget)} USDC · Allocated {usd(String(plan.orders.reduce((sum, row) => sum + BigInt(row.allocatedRaw), BigInt(0))))} USDC</p>
          <div className="copy-form">
            <label htmlFor="plan-trade">Trade to review</label>
            <select id="plan-trade" value={selected} onChange={event => setSelected(event.target.value)}>
              {plan.orders.map(({ trade, allocatedRaw }) => <option key={tradeKey(trade)} value={tradeKey(trade)}>
                {trade.side} {trade.symbol} · {usd(allocatedRaw)} USDC · {walletLabel(trade.wallet)} · Block {trade.block}
              </option>)}
            </select>
          </div>
          {selectedOrder && (selectedOrder.allocatedRaw === "0" ? <p>Allocation rounds down to zero USDC for this trade.</p>
            : <CopyOrderPanel key={selected} symbol={selectedOrder.trade.symbol} order={{
              wallet: selectedOrder.trade.wallet, token: selectedOrder.trade.token,
              side: selectedOrder.trade.side, tradeHash: selectedOrder.trade.hash, amountRaw: selectedOrder.allocatedRaw,
            }} />)}
          <button className="secondary" type="button" onClick={() => setPlan(null)}>Edit budget</button>
        </>}
      {planError && <p className="identity-message" role="alert">{planError}</p>}
    </section>
  </div>;
}
