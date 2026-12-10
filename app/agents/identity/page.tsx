import { withPageEvidence } from "@/lib/storage/page-evidence";
import Link from "next/link";
import type { Metadata } from "next";
import { Search, ShieldCheck } from "lucide-react";
import { BackToRegistry } from "@/components/ui";
import { identityRegistry, type IdentityResult } from "@/lib/identity/registry";
import { lookupBaseIdentity } from "@/lib/identity/server";
import { base } from "@/lib/market";
import { deployment } from "@/lib/storage/runtime";

export const metadata: Metadata = { title: "ERC-8004 Identity Lookup" };

const explorer = "https://basescan.org";

function AddressLink({ address }: { address: string }) {
  return <a className="identity-link" href={`${explorer}/address/${address}`}>{address}</a>;
}

function IdentityDetails({ result }: { result: IdentityResult }) {
  if (result.status === "invalid") {
    return <p className="identity-message negative" role="alert">Enter one decimal agent ID from 0 to 2²⁵⁶ − 1 using digits only.</p>;
  }
  if (result.status === "unavailable") {
    return <p className="identity-message negative" role="alert">The Base registry lookup for agent {result.id} is unavailable. Try again shortly.</p>;
  }

  return <section className="identity-result" aria-label="Base Mainnet identity result">
    <h2>{result.status === "found" ? "Identity found" : "Identity does not exist"}</h2>
    <dl>
      <dt>Agent ID</dt><dd>{result.id}</dd>
      <dt>Base block</dt><dd><a className="identity-link" href={`${explorer}/block/${result.block}`}>{result.block}</a></dd>
      {result.status === "found" && <>
        <dt>NFT owner</dt><dd><AddressLink address={result.owner} /></dd>
        <dt>Registered agent wallet</dt>
        <dd>{result.wallet.status === "present" ? <AddressLink address={result.wallet.value} /> :
          result.wallet.status === "unset" ? "Not configured" : "Unavailable from Base RPC"}</dd>
        <dt>Agent URI</dt>
        <dd>{result.uri.status === "present" ? <code dir="ltr" className="identity-uri">{result.uri.value}</code> :
          result.uri.status === "unset" ? "No agent URI registered" : "Unavailable from Base RPC"}</dd>
      </>}
    </dl>
    {result.status === "found" && <>
      <a className="text-link" href={`${explorer}/nft/${identityRegistry}/${result.id}`}>View identity NFT on BaseScan ↗</a>
      {result.wallet.status === "present" && <Link prefetch={false} className="text-link identity-evidence-link" href={`/trade-proofs/onchain?id=${result.id}`}>Find this wallet’s B20 transfers →</Link>}
      {result.wallet.status === "present" && <Link prefetch={false} className="text-link identity-evidence-link"
        href={{ pathname: "/agents/profile", query: { wallet: result.wallet.value, id: result.id } }}>Open wallet profile →</Link>}
      <p>The NFT owner controls the identity. The registered agent wallet is the payment address listed by the registry. The lookup confirms registry state only. Whether an AI agent autonomously executed any wallet transactions remains unverified.</p>
    </>}
  </section>;
}

export default async function IdentityPage({ searchParams }: { searchParams: Promise<{ id?: string | string[] }> }) {
  const { id } = await searchParams;
  const liveScans = deployment.features.liveScans;
  const result = !liveScans || id === undefined ? null :
    await withPageEvidence(() => lookupBaseIdentity(id), { status: "unavailable", id: "" } as const);
  const submittedId = typeof id === "string" ? id.slice(0, 78) : "";

  return <div className="page-body">
    <BackToRegistry />
    <div className="page-heading">
      <h1>ERC-8004 Identity Lookup</h1>
      <p>Read on-chain identity records from Base Mainnet.</p>
    </div>
    <section className="panel standalone identity-panel" aria-label="Live Base registry">
      <h2 className="flex items-center gap-2"><ShieldCheck size={22} aria-hidden /> Base Mainnet Identity Registry</h2>
      <dl>
        <dt>Chain ID</dt><dd>{base.chainId}</dd>
        <dt>Registry address</dt><dd><AddressLink address={identityRegistry} /></dd>
      </dl>
      {liveScans ? <form action="/agents/identity">
        <label htmlFor="agent-id">Decimal agent ID</label>
        <div className="identity-form">
          <div className="search-field"><Search size={18} aria-hidden /><input id="agent-id" name="id" type="text" inputMode="numeric" maxLength={78} autoComplete="off" placeholder="e.g. 1" defaultValue={submittedId} required /></div>
          <button className="primary" type="submit">Look up identity</button>
        </div>
      </form> : <p>Live registry lookups are unavailable. <Link className="text-link" href="/agents/discovery">Browse reviewed discovery records →</Link></p>}
      {result && <IdentityDetails result={result} />}
    </section>
  </div>;
}
