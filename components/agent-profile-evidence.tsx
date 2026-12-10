import type { AgentProfile, RegistryEvidence } from "@/lib/identity/profile";
import { identityRegistry } from "@/lib/identity/registry";

const explorer = "https://basescan.org";
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 2 });

const registryLabels = {
  "not-requested": "No registration checked",
  invalid: "Invalid agent ID",
  unavailable: "Base registry unavailable",
  missing: "Registration not found",
  matched: "Registered wallet matches",
  mismatch: "Registered wallet differs",
  "wallet-unset": "Registered wallet unset",
  "wallet-unavailable": "Registered wallet unavailable",
};

export function RegistryStatus({ registry }: { registry: RegistryEvidence }) {
  return <>
    <p>{registryLabels[registry.status]}.</p>
    {"id" in registry && <dl>
      <dt>Agent ID</dt><dd><a className="identity-link" href={`${explorer}/nft/${identityRegistry}/${registry.id}`}>{registry.id}</a></dd>
      {"block" in registry && <><dt>Registry read block</dt><dd><a className="identity-link" href={`${explorer}/block/${registry.block}`}>{registry.block}</a></dd></>}
      {"owner" in registry && <><dt>NFT owner</dt><dd><a className="identity-link" href={`${explorer}/address/${registry.owner}`}>{registry.owner}</a></dd></>}
      {"registeredWallet" in registry && registry.registeredWallet &&
        <><dt>Registered wallet</dt><dd><a className="identity-link" href={`${explorer}/address/${registry.registeredWallet}`}>{registry.registeredWallet}</a></dd></>}
    </dl>}
    <p>The registry records an NFT owner and an optional wallet association. Wallet control is checked separately.</p>
  </>;
}

export function AgentProfileEvidence({ profile }: { profile: AgentProfile }) {
  const { activity, ownership, registry } = profile;
  return <section className="panel standalone identity-panel agent-profile-panel agent-profile-indicators" aria-labelledby="profile-indicators">
    <h2 id="profile-indicators">Evidence indicators</h2>
    <dl className="mobile-key-values">
      <dt>Wallet control</dt><dd>{ownership.status === "verified" ? "Verified at time of signing" :
        ownership.status === "unavailable" ? "Verification record unavailable" : "Unverified"}</dd>
      {ownership.status === "verified" && <>
        <dt>Verified at</dt><dd><time dateTime={ownership.evidence.verifiedAt}>{ownership.evidence.verifiedAt}</time></dd>
        <dt>Signature method</dt><dd>{ownership.evidence.method === "eip191" ? "EIP-191 (wallet key)" : <>
          ERC-1271 at <a className="identity-link" href={`${explorer}/block/${ownership.evidence.block}`}>Base block {ownership.evidence.block}</a>
        </>}</dd>
      </>}
      <dt>ERC-8004</dt><dd>{registryLabels[registry.status]}</dd>
      <dt>Autonomous AI execution</dt><dd>Unverified</dd>
      {activity.status === "observed" && <>
        <dt>Evidence source</dt><dd>{activity.source === "audit" ? "Reviewed historical sample" : "Finalized Base scan"}</dd>
        <dt>Verified trades</dt><dd>{activity.verifiedTrades}</dd>
        <dt>Receipt coverage</dt><dd>{activity.receiptConfirmed} of {activity.observedTransactions} observed transactions</dd>
        <dt>Unclassified ratio</dt><dd>{activity.unclassifiedRatio === null ? "Unavailable" :
          `${percent.format(activity.unclassifiedRatio)} · ${activity.unclassified} of ${activity.observedTransactions} observed`}</dd>
        <dt>Observed trading history</dt><dd>{activity.firstTradeBlock === null ? "No verified trade blocks" :
          `${activity.activeBlocks} active blocks · ${activity.firstTradeBlock}–${activity.lastTradeBlock}`}</dd>
        {activity.requestedBlocks !== null && <>
          <dt>Blocks fully traversed</dt><dd>{activity.fullyTraversedBlocks} of {activity.requestedBlocks}
            {activity.traversal === "partial" ? " · partial scan" : ""}</dd>
        </>}
      </>}
    </dl>
    {activity.status !== "observed" && <p>{activity.status === "unavailable" ? "Trading evidence is unavailable for this lookup." :
      "Choose a trading evidence source to calculate activity indicators."}</p>}
    <p>Independent log completeness is unknown. A signature shows control at the time checked. Ownership, registration, and trading evidence leave execution autonomy unverified.</p>
  </section>;
}
