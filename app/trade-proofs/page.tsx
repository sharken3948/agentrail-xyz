import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { PageHeading } from "@/components/ui";
export const metadata = { title: "Trade Proofs" };

export default function TradeProofsPage() {
  return <div className="page-body">
    <div className="registry-heading">
      <PageHeading title="Trade Proofs">Trace reviewed B20 activity to Base transactions and supporting receipts.</PageHeading>
      <div className="registry-actions">
        <Link href="/leaderboard" className="primary">Browse verified trade histories <ArrowRight size={17} /></Link>
        <Link href="/trade-proofs/wallets" className="text-link">Explore B20 wallets <ArrowRight size={17} /></Link>
        <Link href="/trade-proofs/onchain" className="text-link">View onchain B20 evidence <ArrowRight size={17} /></Link>
      </div>
    </div>
  </div>;
}
