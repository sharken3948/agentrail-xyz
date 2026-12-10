"use client";

import { useState, type FormEvent } from "react";
import {
  proofReportApi, proofReportGenerate, proofReportVerify, proofSampleWallet, reportHashPattern,
} from "@/lib/proof-reports/contract";
import { PaymentTerms } from "./payment-terms";
import type { ProofReport } from "@/lib/proof-reports/report";

type Generation = { envelope: ProofReport; links: { page: string; json: string } };
type Result = { method: string; path: string; status: number; json: unknown; offer: string | null; mode: string | null };

export function ProofApiTester({ canGenerate, canScan }: { canGenerate: boolean; canScan: boolean }) {
  const [source, setSource] = useState("audit");
  const [hash, setHash] = useState("");
  const [download, setDownload] = useState<{ expectedHash: string; envelope: ProofReport } | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [pending, setPending] = useState(false);
  const [requestError, setRequestError] = useState(false);

  async function run(path: string, body?: unknown) {
    const method = body === undefined ? "GET" : "POST";
    setPending(true);
    setRequestError(false);
    setResult(null);
    try {
      const response = await fetch(path, {
        method, signal: AbortSignal.timeout(25_000),
        ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      });
      const json: unknown = await response.json();
      setResult({ path, method, status: response.status, json,
        offer: response.headers.get("PAYMENT-REQUIRED"), mode: response.headers.get("Agentrail-Payment-Mode") });
      return response.ok ? json : null;
    } catch {
      setRequestError(true);
      return null;
    } finally {
      setPending(false);
    }
  }

  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setDownload(null);
    const form = new FormData(event.currentTarget);
    const body = { wallet: form.get("wallet"), source,
      ...(source === "live" ? { from: form.get("from"), to: form.get("to") } : {}) };
    const response = await run(proofReportGenerate, body) as Generation | null;
    if (response) setHash(response.envelope.contentHash);
  }

  async function retrieve(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const expectedHash = hash;
    setDownload(null);
    const envelope = await run(`${proofReportApi}/${expectedHash}`) as ProofReport | null;
    if (envelope) setDownload({ expectedHash, envelope });
  }

  return <section className="panel standalone identity-panel b20-panel" aria-labelledby="try-proof-api">
    <h2 id="try-proof-api">Try the API</h2>
    {canGenerate ? <>
    <p>Generate the reviewed sample using stored evidence.{canScan && " For a finalized Base scan, enter both block bounds."}</p>
    <form onSubmit={generate}>
      <fieldset className="proof-api-fields" disabled={pending}>
        <div className="proof-report-form">
          <div><label htmlFor="proof-api-wallet">Base wallet</label><div className="search-field">
            <input id="proof-api-wallet" name="wallet" defaultValue={proofSampleWallet} pattern="0x[0-9a-fA-F]{40}"
              maxLength={42} autoComplete="off" spellCheck={false} required />
          </div></div>
          <div><label htmlFor="proof-api-source">Evidence source</label>
            <select id="proof-api-source" value={source} onChange={event => setSource(event.target.value)}>
              <option value="audit">Reviewed audit sample</option>{canScan && <option value="live">Finalized Base scan</option>}
            </select>
          </div>
          {source === "live" && (["from", "to"] as const).map(field => <div key={field}>
            <label htmlFor={`proof-api-${field}`}>{field === "from" ? "From block" : "To block"}</label>
            <div className="search-field"><input id={`proof-api-${field}`} name={field} inputMode="numeric" maxLength={14}
              pattern="0|[1-9][0-9]{0,13}" required /></div>
          </div>)}
        </div>
        <button className="primary agent-profile-verify" type="submit">Generate report</button>
      </fieldset>
    </form></> : <p>Generation is unavailable in this beta. Retrieve an existing report to check its integrity.</p>}
    <form onSubmit={retrieve}>
      <fieldset className="proof-api-fields" disabled={pending}>
        <label htmlFor="proof-api-hash">Expected content hash</label>
        <div className="search-field"><input id="proof-api-hash" value={hash} onChange={event => {
          setHash(event.target.value);
          setDownload(null);
        }} pattern="[0-9a-f]{64}" maxLength={64} required autoComplete="off" spellCheck={false} /></div>
        <div className="proof-api-actions">
          <button className="primary" type="submit" disabled={!reportHashPattern.test(hash)}>Retrieve report</button>
          <button className="primary" type="button" disabled={!download}
            onClick={() => download && void run(proofReportVerify, download)}>Verify retrieved report</button>
        </div>
      </fieldset>
    </form>
    <div role="status">
      {pending && <p>Waiting for the API response…</p>}
      {requestError && <p className="identity-message">The API response could not be read.</p>}
      {result && <p><strong>HTTP {result.status}</strong> <code className="reconciliation-url">{result.method} {result.path}</code></p>}
    </div>
    {result?.status === 402 && <PaymentTerms offer={result.offer} mode={result.mode} />}
    {result && <pre className="reconciliation-json" tabIndex={0} aria-label="API response JSON">
      {JSON.stringify(result.json, null, 2)}
    </pre>}
  </section>;
}
