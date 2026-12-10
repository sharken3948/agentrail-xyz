import { Leaderboard } from "@/components/leaderboard";
import { walletSnapshot } from "@/lib/performance/local-snapshot";

export const metadata = { title: "B20 Leaderboard" };

export default async function LeaderboardPage({ searchParams }: {
  searchParams: Promise<{ sort?: string | string[] }>;
}) {
  const sort = (await searchParams).sort === "trades" ? "trades" : "volume";
  return <div className="page-body">
    <div className="page-heading">
      <h1>B20 Leaderboard</h1>
      <p>Base wallets with verified B20 trades in the November 12–27, 2026 snapshot. Rankings use settled USDC volume or confirmed trade count. Partial FIFO PnL covers verified-basis sales before network fees.</p>
    </div>
    <Leaderboard rows={walletSnapshot.leaderboard(sort)} sort={sort} />
  </div>;
}
