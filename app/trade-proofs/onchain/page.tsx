import { withPageEvidence } from "@/lib/storage/page-evidence";
import { deployment } from "@/lib/storage/runtime";
import type { Metadata } from "next";
import Link from "next/link";
import { Layers3 } from "lucide-react";
import { B20Evidence } from "@/components/b20-evidence";
import { b20Assets } from "@/lib/b20/assets";
import { defaultRange, maxRange, scanWindow } from "@/lib/b20/evidence";
import { lookupAgentTransfers } from "@/lib/b20/server";

export const metadata: Metadata = { title: "Onchain B20 Evidence" };

const path = "/trade-proofs/onchain";
const explorer = "https://basescan.org";
type Params = Partial<Record<"id" | "from" | "to" | "end" | "offset" | "windowFingerprint" | "wallet", string | string[]>>;
type Lookup = Awaited<ReturnType<typeof lookupAgentTransfers>>;

function EvidenceResults({ lookup }: { lookup: Lookup }) {
  const { identity, evidence } = lookup;
  if (identity.status === "invalid") return <p role="alert">Enter a valid decimal ERC-8004 agent ID.</p>;
  if (identity.status === "missing") return <p>No ERC-8004 identity exists for agent {identity.id}.</p>;
  if (identity.status === "unavailable") return <p role="alert">The Base RPC could not resolve this identity. Try again shortly.</p>;
  if (identity.wallet.status === "unset") return <p>This identity has no registered agent wallet.</p>;
  if (identity.wallet.status === "unavailable") return <p role="alert">The registered wallet could not be read. Try again shortly.</p>;
  if (lookup.walletChanged) return <p role="alert">The registered wallet no longer matches this evidence page. Submit a fresh search to use the current wallet.</p>;
  if (!evidence) return null;

  const wallet = identity.wallet.value;
  const walletLink = `${explorer}/address/${wallet}`;
  const id = identity.id;

  return <section className="b20-results" aria-label="Base B20 transfer observations">
    <div className="b20-summary">
      <Link className="text-link" href={`/agents/identity?id=${id}`} prefetch={false}>ERC-8004 agent {id} ↗</Link>
      <p>Registered wallet <a className="identity-link" href={walletLink}>{wallet}</a> · Registry block {identity.block}</p>
    </div>
    <B20Evidence evidence={evidence} pathname={path} subject={{ id, wallet }} registered />
  </section>;
}

const fieldValue = (input: string | string[] | undefined, length: number) =>
  typeof input === "string" ? input.slice(0, length) : "";

export default async function OnchainEvidencePage({ searchParams }: { searchParams: Promise<Params> }) {
  const query = await searchParams;
  const params = { ...query, from: query.from === "" ? undefined : query.from, to: query.to === "" ? undefined : query.to };
  const liveScans = deployment.features.liveScans;
  const lookup = !liveScans || query.id === undefined ? null : await withPageEvidence(() => lookupAgentTransfers(query.id, params, query.wallet),
    { identity: { status: "unavailable", id: "" } } as const);

  return <div className="page-body">
    <Link className="back-link" href="/trade-proofs">‹ &nbsp; Trade Proofs</Link>
    <div className="page-heading"><h1>Onchain B20 Evidence</h1>
      <p>Explore finalized Base transfer logs involving an ERC-8004 identity’s currently registered wallet.</p>
    </div>
    <section className="panel standalone identity-panel b20-panel" aria-label="Base B20 evidence search">
      <h2 className="flex items-center gap-2"><Layers3 size={22} aria-hidden /> Wallet transfer lookup</h2>
      {liveScans ? <><form action={path} className="b20-form">
        <div><label htmlFor="b20-id">Decimal agent ID</label><div className="search-field"><input id="b20-id" name="id" inputMode="numeric" maxLength={78} required defaultValue={fieldValue(query.id, 78)} /></div></div>
        <div><label htmlFor="b20-from">From block</label><div className="search-field"><input id="b20-from" name="from" inputMode="numeric" maxLength={14} defaultValue={fieldValue(query.from, 14)} /></div></div>
        <div><label htmlFor="b20-to">To block</label><div className="search-field"><input id="b20-to" name="to" inputMode="numeric" maxLength={14} defaultValue={fieldValue(query.to, 14)} /></div></div>
        <button type="submit" className="primary">Scan transfers</button>
      </form>
      <p>Leave both bounds blank for the latest {defaultRange.toLocaleString("en-US")} finalized blocks. Custom ranges can cover up to {maxRange.toLocaleString("en-US")} blocks, scanned in windows of {scanWindow}.</p></> :
        <p>Live transfer lookups are unavailable. <Link className="text-link" href="/trade-proofs/wallets">Browse historical wallet evidence →</Link></p>}
      <p><a className="identity-link" href="https://www.base.org/assets">Base-verified assets</a> · {b20Assets.map(asset => asset.symbol).join(", ")}.</p>
      <p>Verified direction requires a matched, isolated Slipstream B20/USDC fill with wallet settlement. ERC-8004 supplies the wallet association. Autonomous AI initiation is unverified. Reverted calls leave no surviving transfer logs. Results cover the displayed window and depend on RPC completeness.</p>
      {lookup && <EvidenceResults lookup={lookup} />}
    </section>
  </div>;
}
