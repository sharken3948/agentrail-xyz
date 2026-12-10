import Link from "next/link";
import { PageHeading } from "@/components/ui";

export const metadata = { title: "x402 API" };

export default function X402Page() {
  return <div className="page-body">
    <PageHeading title="x402 API">Base USDC</PageHeading>
    <section className="panel standalone">
      <h2>Agent-to-agent access</h2>
      <p>USDC billing is unavailable. Existing proof report retrieval and verification are free.</p>
      <p>The read-only AI Agent API provides verified wallet evidence and trade quotes.</p>
      <p><Link className="text-link" href="/developers/agent-api">AI Agent API →</Link></p>
      <p><Link className="text-link" href="/trade-proofs/reconciliation-api">B20 reconciliation API →</Link></p>
      <p><Link className="text-link" href="/proof-reports/developers">Proof Report API →</Link></p>
    </section>
  </div>;
}
