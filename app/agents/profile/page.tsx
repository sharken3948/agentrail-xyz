import { withPageEvidence, withPublishedProfile } from "@/lib/storage/page-evidence";
import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { ShieldCheck } from "lucide-react";
import { AgentProfileEvidence, RegistryStatus } from "@/components/agent-profile-evidence";
import { BackToRegistry, WalletAddressLink } from "@/components/ui";
import { WalletOwnershipForm } from "@/components/wallet-ownership";
import { WalletPerformanceResults } from "@/components/wallet-performance";
import { createBaseRpc } from "@/lib/base/rpc";
import { agentProfilePath, assembleAgentProfile } from "@/lib/identity/profile";
import { profileStore } from "@/lib/identity/profile-store";
import { queryIdentity, type IdentityResult } from "@/lib/identity/registry";
import { trustedProfileOrigin } from "@/lib/identity/wallet-ownership";
import { lookupAuditedPerformance } from "@/lib/performance/audit";
import type { WalletPerformance } from "@/lib/performance/analytics";
import { lookupWalletPerformance, performanceBounds } from "@/lib/performance/server";
import { parseBaseAddress } from "@/lib/wallets/model";
import { deployment } from "@/lib/storage/runtime";

export const metadata: Metadata = { title: "Agent Profile" };
type Query = Partial<Record<"wallet" | "id" | "source" | "from" | "to", string | string[]>>;
const field = (value: unknown, limit: number) => typeof value === "string" ? value.slice(0, limit) : "";
const sample = "0x03a76CD88814C9fcF57d12D7C1c0E2969E613e31";

export default async function AgentProfilePage({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  const wallet = parseBaseAddress(query.wallet);
  const { liveScans, reportGeneration, walletSigning, identityPublication } = deployment.features;
  const lookup = <section className="panel standalone identity-panel agent-profile-panel" aria-labelledby="find-profile">
    <h2 id="find-profile">Find a Base wallet</h2>
    <form action={agentProfilePath} className="b20-form agent-profile-search">
      <div><label htmlFor="profile-wallet">Base wallet</label><div className="search-field">
        <input name="wallet" id="profile-wallet" required defaultValue={field(query.wallet, 42)} maxLength={42} autoComplete="off" spellCheck={false} placeholder="0x…" />
      </div></div>
      {liveScans && <div><label htmlFor="profile-agent-id">ERC-8004 ID (optional)</label><div className="search-field">
        <input name="id" id="profile-agent-id" defaultValue={field(query.id, 78)} maxLength={78} inputMode="numeric" />
      </div></div>}
      <button className="primary" type="submit">Open profile</button>
    </form>
    {query.wallet !== undefined && !wallet && <p className="identity-message" role="alert">Enter a valid nonzero Base wallet address.</p>}
    <p><Link className="text-link" href={{ pathname: "/wallets", query: { wallet: wallet ?? undefined } }}>
      Search the B20 wallet snapshot →
    </Link></p>
    {!wallet && <Link className="text-link" prefetch={false}
      href={{ pathname: agentProfilePath, query: { wallet: sample, source: "audit" } }}>See a wallet with reviewed trading evidence →</Link>}
  </section>;

  if (!wallet) return <div className="page-body profile wallet-agent-profile">
    <BackToRegistry />
    <div className="profile-heading"><h1>Agent Profile</h1><p>Inspect Base wallet evidence, optional identity claims, and verified trading activity.</p></div>
    {lookup}
  </div>;

  const origin = trustedProfileOrigin((await headers()).get("host"));
  const bounds = performanceBounds(query.from, query.to);
  const storedPromise = origin && identityPublication ?
    withPublishedProfile(() => profileStore.read(origin, wallet), "unavailable" as const) : Promise.resolve(null);
  const performancePromise = liveScans && query.source === "live" && bounds ?
    withPageEvidence(() => lookupWalletPerformance(wallet, bounds), { status: "unavailable", reason: "upstream" } as const) : Promise.resolve(null);
  const selectedId = query.id === "" ? undefined : query.id;
  const readRegistry = (id: unknown): Promise<IdentityResult | null> => !liveScans || id === undefined || id === null ? Promise.resolve(null) :
    withPageEvidence(() => queryIdentity(id, createBaseRpc(AbortSignal.timeout(8_000))), { status: "unavailable", id: String(id).slice(0, 78) } as const);
  const registryPromise = selectedId === undefined
    ? storedPromise.then(record => readRegistry(record && record !== "unavailable" ? record.claim?.agentId : null))
    : readRegistry(selectedId);
  const [stored, live, registry] = await Promise.all([storedPromise, performancePromise, registryPromise]);
  const claim = stored && stored !== "unavailable" ? stored.claim : null;
  const id = selectedId ?? claim?.agentId;

  const audit = query.source === "audit" ? lookupAuditedPerformance(wallet) : null;
  const report: WalletPerformance | null = live?.status === "ready" ? live.report : audit;
  const message = query.source !== undefined && query.source !== "audit" && query.source !== "live" ? "Choose a supported evidence source." :
    query.source === "audit" && !audit ? "This wallet has no reviewed historic sample." :
    query.source === "live" && !liveScans ? "Live wallet scans are unavailable. Choose the reviewed audit sample." :
    query.source === "live" && !bounds ? "Use both inclusive block bounds within 2,000 blocks, or leave both blank." :
    live?.status === "invalid-range" ? `Use an end block at or below finalized block ${live.head}.` :
    live?.status === "unavailable" ? "The Base scan did not return usable evidence." : null;
  const profile = assembleAgentProfile(wallet, stored, registry, report ?? (message ? "unavailable" : null));
  const sourceHref = (source: string) => ({
    pathname: agentProfilePath, query: { wallet, id: typeof id === "string" ? id : undefined, source },
  });
  return <div className="page-body profile wallet-agent-profile">
    <BackToRegistry />
    <div className="profile-heading">
      <h1>Agent Profile</h1>
      <p className="agent-profile-address"><WalletAddressLink address={wallet} /></p>
      <div className="profile-tags">
        <span className="tag">Base Mainnet</span>
        {profile.ownership.status === "verified" && <span className="status status-wallet-verified">Wallet control verified at signing</span>}
        {profile.claim && <span className="tag muted">Self-described AI agent claim</span>}
      </div>
    </div>
    {lookup}
    <div className="profile-grid agent-profile-section">
      <section className="panel standalone identity-panel agent-profile-panel" aria-labelledby="profile-identity">
        <h2 className="flex items-center gap-2" id="profile-identity"><ShieldCheck aria-hidden size={20} /> Identity overview</h2>
        <dl><dt>Network</dt><dd>Base Mainnet · Chain ID {profile.chainId}</dd></dl>
        <h3>User-provided claim</h3>
        {profile.claim ? <dl>
          <dt>Agent name</dt><dd>{profile.claim.name}</dd>
          {profile.claim.description && <><dt>Description</dt><dd>{profile.claim.description}</dd></>}
          {profile.claim.agentId !== null && <><dt>Claimed ERC-8004 ID</dt><dd>{profile.claim.agentId}</dd></>}
          <dt>Published</dt><dd><time dateTime={profile.claim.claimedAt}>{profile.claim.claimedAt}</time></dd>
        </dl> : <p>{identityPublication ? "No signed profile claim is published for this wallet." : "Public wallet claims are disabled."}</p>}
        <h3>ERC-8004 registry evidence</h3>
        <RegistryStatus registry={profile.registry} />
      </section>
      <AgentProfileEvidence profile={profile} />
    </div>

    <section className="panel standalone identity-panel agent-profile-panel agent-profile-section" aria-labelledby="profile-trading">
      <h2 id="profile-trading">Trading activity and performance</h2>
      <p>{liveScans ? "Choose finalized Base activity or a reviewed sample to inspect verified trades, evidence coverage, and risk limits." :
        "Open the reviewed sample to inspect its verified trades, coverage, and risk limits."}</p>
      <div className="discovery-choices agent-profile-links">
        {liveScans && <Link className="primary" prefetch={false} href={sourceHref("live")}>Scan finalized history</Link>}
        <Link className="text-link" prefetch={false} href={sourceHref("audit")}>Load reviewed audit sample →</Link>
        {liveScans && <Link className="text-link" prefetch={false} href={{ pathname: "/trade-proofs/wallets/performance", query: { wallet } }}>Analyze a specific range →</Link>}
        {reportGeneration && <Link className="text-link" prefetch={false} href={{ pathname: "/proof-reports", query: { wallet,
          source: report?.scope.source, from: report?.scope.source === "live" ? String(report.scope.from) : undefined,
          to: report?.scope.source === "live" ? String(report.scope.to) : undefined,
          agentId: identityPublication && liveScans ? field(id, 78) : undefined } }}>Create a proof report →</Link>}
      </div>
      {message && <p className="identity-message" role="alert">{message}</p>}
    </section>
    {report ? <div className="agent-profile-section"><WalletPerformanceResults report={report} reportsEnabled={reportGeneration} /></div> :
      <section className="panel standalone identity-panel agent-profile-panel agent-profile-section" aria-labelledby="profile-risk">
        <h2 id="profile-risk">Risk and uncertainty</h2>
        <p>Performance requires verified trades and a reported evidence scope. Realized PnL also requires complete inventory and acquisition history.</p>
      </section>}
    <div className="agent-profile-section">
      {origin && walletSigning ? <WalletOwnershipForm key={wallet} wallet={wallet} claim={profile.claim} publish={identityPublication} /> :
        <section className="panel standalone identity-panel agent-profile-panel"><h2>Wallet verification unavailable</h2>
          <p>{walletSigning ? "Open Agentrail at the configured signing origin to verify a wallet." : "Wallet signing is unavailable in this beta."}</p></section>}
    </div>
  </div>;
}
