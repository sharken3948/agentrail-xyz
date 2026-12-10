import Link from "next/link";
import { WalletPerformanceProfile, b20WalletPath } from "@/components/b20-wallet-profile";
import { walletSnapshot } from "@/lib/performance/local-snapshot";
import { WalletAnalysisPanel } from "@/components/wallet-analysis-panel";
import { CopyPosition } from "@/components/copy-position";
import { FollowAgent } from "@/components/follow-agent";
import { CopyabilityPanel } from "@/components/copyability-panel";
import { walletPerformanceView } from "@/lib/performance/wallet-view";
import { WalletRefreshPanel } from "@/components/wallet-refresh-panel";
import { parseBaseAddress } from "@/lib/wallets/model";

export const metadata = { title: "B20 Wallet Performance" };

export default async function WalletsPage({ searchParams }: {
  searchParams: Promise<{ wallet?: string | string[]; evidence?: string | string[] }>;
}) {
  const { wallet, evidence } = await searchParams;
  const input = typeof wallet === "string" ? wallet.trim() : "";
  const address = parseBaseAddress(input);
  const view = address ? await walletPerformanceView(address) : null;
  const result = view?.record;
  const refresh = view?.refresh;
  const current = view?.forward;
  const report = view?.published;
  const analysis = view?.localAnalysis;
  const inventory = current?.result ?? view?.imported;
  const format = new Intl.NumberFormat("en-US");

  return <div className="page-body profile">
    <Link className="back-link" href="/leaderboard">‹ &nbsp; B20 Leaderboard</Link>
    <div className="profile-heading">
      <h1>B20 Wallet Performance</h1>
      <p>Search {format.format(walletSnapshot.size)} Base B20 participants from the November 12–27, 2026 snapshot.</p>
    </div>
    <div className="stack">
      <section className="panel standalone identity-panel" aria-labelledby="b20-wallet-search">
        <h2 id="b20-wallet-search">Find a Base wallet</h2>
        <form className="b20-form b20-snapshot-search" action={b20WalletPath}>
          <div><label htmlFor="b20-wallet-address">Wallet address</label><div className="search-field">
            <input id="b20-wallet-address" name="wallet" defaultValue={input.length <= 128 ? input : ""} placeholder="0x…" autoComplete="off" spellCheck={false} required />
          </div></div>
          <button className="primary" type="submit">Open wallet profile</button>
        </form>
        {wallet !== undefined && !address && <p className="identity-message" role="alert">Enter a valid nonzero Base wallet address.</p>}
        {address && !result && <p className="identity-message" role="status">
          This address is outside the B20 participant snapshot for blocks {format.format(walletSnapshot.range.from)}–{format.format(walletSnapshot.range.to)}.
        </p>}
      </section>
      {view && result && <WalletPerformanceProfile result={result}>
        {result.performance && evidence !== "1" && process.env.VERCEL_ENV !== "preview" && <>
          <FollowAgent key={`follow-${result.wallet}`} wallet={result.wallet} />
          <CopyPosition key={`copy-${result.wallet}`} wallet={result.wallet}
            holdings={view.assets.flatMap(asset => asset.position ? [{ ...asset, position: asset.position }] : [])} />
        </>}
        <CopyabilityPanel key={result.wallet} wallet={result.wallet} assets={view.assets} />
        {report?.report ? <WalletAnalysisPanel report={report.report.report} publication={report.report} /> :
          analysis && <WalletAnalysisPanel report={analysis} />}
        {refresh && current === undefined && <section className="panel standalone identity-panel">
          <h2>Wallet refresh</h2>
          <p>The forward checkpoint is temporarily unavailable.</p>
        </section>}
        {current?.quarantined && <section className="panel standalone identity-panel">
          <h2>Wallet refresh</h2>
          <p>The forward checkpoint is under review after a canonical evidence disagreement.</p>
        </section>}
        {inventory && <WalletRefreshPanel result={inventory} />}
      </WalletPerformanceProfile>}
    </div>
  </div>;
}
