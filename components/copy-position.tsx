"use client";

import { useState, type FormEvent } from "react";
import type { CopyPositionEvidence } from "@/lib/performance/copyability";
import { parseUsdcBudget, type CopyOrder } from "@/lib/performance/copy-plan";
import { BudgetInput, CopyOrderPanel } from "./copy-order";

type Holding = { token: string; symbol: string; position: CopyPositionEvidence };

export function CopyPosition({ wallet, holdings }: {
  wallet: string; holdings: Holding[];
}) {
  const [selected, setSelected] = useState(holdings[0]?.token ?? "");
  const [budget, setBudget] = useState("");
  const [order, setOrder] = useState<CopyOrder | null>(null);
  const [error, setError] = useState("");
  const holding = holdings.find(row => row.token === selected);

  function prepare(event: FormEvent) {
    event.preventDefault();
    const raw = parseUsdcBudget(budget);
    if (raw === null || !holding) {
      setError("Select a holding and enter a positive USDC amount with up to six decimal places.");
      return;
    }
    setError("");
    setOrder({ wallet, token: holding.token, side: "BUY", amountRaw: String(raw) });
  }

  return <section className="panel standalone identity-panel" aria-labelledby="copy-position-title">
    <h2 id="copy-position-title">Copy Position</h2>
    {!holding ? <p>This agent has no verified holdings available to copy.</p> : <>
      <p>Use your Base USDC to buy a token from this agent’s verified holdings.</p>
      {!order ? <form className="copy-form" onSubmit={prepare}>
        <label htmlFor="copy-holding">Verified holding</label>
        <select id="copy-holding" value={selected} onChange={event => setSelected(event.target.value)}>
          {holdings.map(row => <option key={row.token} value={row.token}>{row.symbol} · {row.token.slice(0, 9)}…{row.token.slice(-4)}</option>)}
        </select>
        <p>Holding verified through block {holding.position.observedThrough.toLocaleString("en-US")}.</p>
        <BudgetInput value={budget} onChange={setBudget} />
        <button className="primary" type="submit">Continue to quote</button>
      </form> : <>
        <p>{holding.symbol} · {budget.trim()} USDC budget</p>
        <CopyOrderPanel order={order} symbol={holding.symbol} />
        <button type="button" className="secondary" onClick={() => setOrder(null)}>Edit holding or budget</button>
      </>}
      {error && <p className="identity-message" role="alert">{error}</p>}
    </>}
  </section>;
}
