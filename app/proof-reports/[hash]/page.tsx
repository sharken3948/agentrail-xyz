import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { ProofReportView } from "@/components/proof-report";
import { createProofReadAdmission } from "@/lib/proof-reports/http";
import { proofReportPath, reportHashPattern } from "@/lib/proof-reports/report";
import { readPublicProofReport } from "@/lib/proof-reports/store";
import { publicIngressAllowed } from "@/lib/storage/request-boundary";
import { deployment } from "@/lib/storage/runtime";

export const metadata = { title: "Wallet Proof Report" };
export const dynamic = "force-dynamic";
const admit = createProofReadAdmission();

async function readReport(hash: string) {
  const slot = await admit();
  if (!slot.release) return "unavailable" as const;
  try { return await readPublicProofReport(hash); }
  finally { await slot.release().catch(() => {}); }
}

export default async function ProofReportPage({ params }: { params: Promise<{ hash: string }> }) {
  const { hash } = await params;
  if (!reportHashPattern.test(hash) || !publicIngressAllowed(await headers(), deployment)) notFound();
  const result = await readReport(hash).catch(() => "unavailable" as const);
  if (result === null) notFound();
  return <div className="page-body profile">
    <Link className="back-link" href={proofReportPath}>‹ &nbsp; Create a Proof Report</Link>
    {result === "unavailable" ? <section className="panel standalone"><h1>Report unavailable</h1>
      <p role="alert">The stored snapshot could not be read or verified.</p></section> : <ProofReportView envelope={result} />}
  </div>;
}
