import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { PageHeading } from "@/components/ui";
export const metadata = { title: "Agent Registry" };

export default function AgentsPage() {
  return <div className="page-body">
    <div className="registry-heading">
      <PageHeading title="Agent Registry">Find verified Base wallets and inspect ERC-8004 registry evidence.</PageHeading>
      <div className="registry-actions">
        <Link href="/wallets" className="primary">Find a verified wallet <ArrowRight size={17} /></Link>
        <Link href="/agents/profile" className="text-link">Open a wallet profile <ArrowRight size={17} /></Link>
        <Link href="/agents/discovery" className="text-link">Discover Base agents <ArrowRight size={17} /></Link>
        <Link href="/agents/identity" className="text-link">Look up a Base identity <ArrowRight size={17} /></Link>
      </div>
    </div>
  </div>;
}
