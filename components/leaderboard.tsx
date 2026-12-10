import Link from "next/link";
import { b20WalletPath, formatUSDC, identityLabel, UtcTime } from "./b20-wallet-profile";
import type { LeaderboardSort, RankedWallet } from "@/lib/performance/snapshot";

function TradeCount({ buys, sells }: { buys: number; sells: number }) {
  return <>{buys + sells} <small>({buys} BUY / {sells} SELL)</small></>;
}

function FifoPnl({ performance }: { performance: RankedWallet["performance"] }) {
  return performance.realized === null ? <>Unavailable</> :
    <>{formatUSDC(performance.realized)} <small>({performance.pricedSales}/{performance.sells} sales)</small></>;
}

function ProfileLink({ wallet }: { wallet: string }) {
  return <Link className="text-link" title={wallet} aria-label={`Open wallet profile for ${wallet}`}
    href={{ pathname: b20WalletPath, query: { wallet } }}>
    {wallet.slice(0, 8)}…{wallet.slice(-6)}
  </Link>;
}

export function Leaderboard({ rows, sort }: { rows: RankedWallet[]; sort: LeaderboardSort }) {
  return <section className="panel list-panel" aria-labelledby="b20-ranking-title">
    <div className="section-head">
      <h2 id="b20-ranking-title">Verified trading wallets <small>· {rows.length} ranked</small></h2>
      <Link className="text-link" href={b20WalletPath}>Search wallets →</Link>
    </div>
    <form className="filters" action="/leaderboard">
      <label className="flex flex-wrap items-center gap-3">Rank by
        <select name="sort" defaultValue={sort}>
          <option value="volume">Confirmed USDC volume</option>
          <option value="trades">Confirmed trade count</option>
        </select>
      </label>
      <button className="primary" type="submit">Apply</button>
    </form>
    <div className="ranked-agent-results">
      <div className="table-scroll">
        <table aria-label="Verified B20 wallet rankings">
          <thead><tr><th scope="col">Rank</th><th scope="col">Wallet</th><th scope="col">ERC-8004 IDs</th>
            <th scope="col" aria-sort={sort === "trades" ? "descending" : undefined}>Confirmed trades</th>
            <th scope="col" aria-sort={sort === "volume" ? "descending" : undefined}>Volume (USDC)</th>
            <th scope="col">Partial FIFO PnL (USDC)</th><th scope="col">Last analyzed (UTC)</th><th scope="col">Verification</th></tr></thead>
          <tbody>{rows.map(({ wallet, performance }, index) => <tr key={wallet}>
            <td>{index + 1}</td><th scope="row"><ProfileLink wallet={wallet} /></th>
            <td className="b20-leaderboard-ids">{performance.agents.map(agent => `#${agent.id}`).join(", ")}</td>
            <td><TradeCount buys={performance.buys} sells={performance.sells} /></td><td>{formatUSDC(performance.volume)}</td>
            <td><FifoPnl performance={performance} /></td>
            <td><UtcTime time={performance.time} /></td>
            <td><span className="status status-wallet-verified">{identityLabel.VERIFIED}</span></td>
          </tr>)}</tbody>
        </table>
      </div>
      <ol className="agent-cards" aria-label="Verified B20 wallet rankings">
        {rows.map(({ wallet, performance }, index) => <li key={wallet} className="agent-card">
          <div className="agent-card-heading">
            <div className="agent-card-identity"><span className="agent-card-rank">#{index + 1}</span><ProfileLink wallet={wallet} /></div>
            <span className="status status-wallet-verified">{identityLabel.VERIFIED}</span>
          </div>
          <dl className="b20-leaderboard-metrics">
            <div><dt>Confirmed trades</dt><dd><TradeCount buys={performance.buys} sells={performance.sells} /></dd></div>
            <div><dt>Volume (USDC)</dt><dd>{formatUSDC(performance.volume)}</dd></div>
            <div><dt>Partial FIFO PnL (USDC)</dt><dd><FifoPnl performance={performance} /></dd></div>
            <div><dt>Last analyzed</dt><dd><UtcTime time={performance.time} /></dd></div>
            <div><dt>ERC-8004 IDs</dt><dd>{performance.agents.map(agent => `#${agent.id}`).join(", ")}</dd></div>
          </dl>
        </li>)}
      </ol>
    </div>
  </section>;
}
