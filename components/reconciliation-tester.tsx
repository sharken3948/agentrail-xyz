"use client";

import { useState, type FormEvent } from "react";
import { reconciliationPath } from "@/lib/reconciliation/contract";
import { PaymentTerms } from "./payment-terms";
import type { ReconciliationResult } from "@/lib/reconciliation/api";

type Fields = { wallet: string; from: string; to: string; asset: string };
type ApiError = { error: { code: string; message: string } };
type ResponseState = { url: string; status: number; body: ReconciliationResult | ApiError; offer: string | null; mode: string | null };

export function ReconciliationTester({ sample, assets }: { sample: Fields; assets: string[] }) {
  const [fields, setFields] = useState(sample);
  const [result, setResult] = useState<ResponseState | null>(null);
  const [pending, setPending] = useState(false);
  const [requestError, setRequestError] = useState(false);
  const body = result?.body;
  const success = body && "pagination" in body ? body : null;

  async function run(url: string) {
    setPending(true);
    setRequestError(false);
    setResult(null);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      setResult({ url, status: response.status, body: await response.json(),
        offer: response.headers.get("PAYMENT-REQUIRED"), mode: response.headers.get("Agentrail-Payment-Mode") });
    } catch {
      setRequestError(true);
    } finally {
      setPending(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const { asset, ...required } = fields;
    const query = new URLSearchParams(required);
    if (asset) query.set("asset", asset);
    void run(`${reconciliationPath}?${query}`);
  }

  function nextPage() {
    if (!success?.pagination.next || !result) return;
    const query = new URLSearchParams(result.url.split("?")[1]);
    const { end, offset, windowFingerprint } = success.pagination.next;
    query.set("end", end);
    query.set("offset", String(offset));
    if (windowFingerprint) query.set("windowFingerprint", windowFingerprint);
    else query.delete("windowFingerprint");
    void run(`${reconciliationPath}?${query}`);
  }

  return <section className="panel standalone identity-panel b20-panel" aria-labelledby="try-api">
    <h2 id="try-api">Try the API</h2>
    <p>The form starts with a previously verified Base trade. Edit the wallet and block bounds to run your own query.</p>
    <form className="b20-form reconciliation-form" onSubmit={submit}>
      <div><label htmlFor="api-wallet">Base wallet</label><div className="search-field">
        <input id="api-wallet" name="wallet" value={fields.wallet} onChange={event => setFields({ ...fields, wallet: event.target.value })}
          pattern="0x[0-9a-fA-F]{40}" required maxLength={42} autoComplete="off" spellCheck={false} />
      </div></div>
      {(["from", "to"] as const).map(key => <div key={key}>
        <label htmlFor={`api-${key}`}>{key === "from" ? "From block" : "To block"}</label>
        <div className="search-field"><input id={`api-${key}`} name={key} value={fields[key]}
          onChange={event => setFields({ ...fields, [key]: event.target.value })}
          inputMode="numeric" pattern="0|[1-9][0-9]{0,13}" maxLength={14} required /></div>
      </div>)}
      <div><label htmlFor="api-asset">Asset</label><div className="search-field">
        <select id="api-asset" name="asset" value={fields.asset} onChange={event => setFields({ ...fields, asset: event.target.value })}>
          <option value="">All B20 assets</option>
          {assets.map(asset => <option key={asset}>{asset}</option>)}
        </select>
      </div></div>
      <button className="primary" type="submit" disabled={pending}>Send request</button>
    </form>
    <div aria-live="polite">
      {pending && <p>Requesting finalized Base evidence…</p>}
      {requestError && <p className="identity-message">The API response could not be read. Try again shortly.</p>}
      {result && <div className="b20-results">
        <h3>HTTP {result.status}</h3>
        <p className="reconciliation-url"><code>GET {result.url}</code></p>
        {success && <p>{success.verifiedTrades.length} verified · {success.transferOnly.length} transfer-only · {success.unclassified.length} unclassified</p>}
        {body && "error" in body && <p className="identity-message">{body.error.message}</p>}
        {result.status === 402 && <PaymentTerms offer={result.offer} mode={result.mode} />}
        <pre className="reconciliation-json" tabIndex={0} aria-label="API response JSON">{JSON.stringify(body, null, 2)}</pre>
        {success?.pagination.next && <button className="primary" type="button" onClick={nextPage}>Next page</button>}
      </div>}
    </div>
  </section>;
}
