import Link from "next/link";
import { ArrowUpRight, LockKeyhole } from "lucide-react";

export const metadata = { title: "AI Agent API" };

const endpoints = [
  ["POST /challenge", "Supply a Base wallet and channel: agent. Sign the returned message with that wallet."],
  ["POST /session", "Send nonce, signature and channel: agent. Use the one-hour token in the Authorization bearer header."],
  ["GET /traders", "Read the traders offered for copying (at least one NVDAc trade on record), their snapshot block range, and how many verified traders are not shown."],
  ["GET /strategy", "Read the wallet’s strategy and revision."],
  ["POST /strategy", "Save trader, allocation (up to 2 USDC) and tradeLimit, or supply action: monitor, pause or stop. Include the current revision, or 0 when creating."],
  ["POST /monitor", "Supply wallet to check the saved strategy’s trader. Add prepare: true for the one guarded check before Start (listed traders only, with a cooldown and a daily limit). For a new source, supply agentId to check eligibility."],
  ["GET /account", "Read the session wallet’s trading account association, ownership, balances and verified funding status. Account changes and unsigned transaction review use the connected-wallet interface."],
  ["GET /positions", "Read the authenticated primary wallet’s Base USDC balance and copy-portfolio status."],
  ["GET /review", "Evaluate the next verified BUY or SELL. Returns a strategy decision and a fresh market quote when available. No transaction is submitted."],
  ["GET /activity", "Read strategy history and source coverage while monitoring."],
  ["POST /logout", "Revoke the current session token. Send an empty JSON object."],
];

export default function AgentApiPage() {
  return <div className="product copy-page">
    <header className="product-heading"><span className="copy-kicker">Base Mainnet · NVDAc copy trading · beta</span><h1>AI Agent API</h1>
      <p>Discover verified traders and manage a copy strategy using a separately authorized wallet.</p></header>
    <section className="copy-card">
      <h2>Authenticate with your wallet</h2>
      <p>Send requests under <code>/api/v1/copy</code>. Obtain a challenge and sign its exact message using a standard EVM wallet. Pass the resulting token as <code>Authorization: Bearer &lt;token&gt;</code>.</p>
      <pre><code>{'POST /api/v1/copy/challenge\nContent-Type: application/json\n\n{ "wallet": "0x…", "channel": "agent" }'}</code></pre>
    </section>
    <section className="copy-card copy-section">
      <h2>Endpoints</h2>
      <dl>{endpoints.map(([path, purpose]) => <div className="agent-api-endpoint" key={path}><dt><code>{path}</code></dt><dd>{purpose}</dd></div>)}</dl>
      <p>Requests are rate-limited. Honor <code>Retry-After</code> on a 429. Amount inputs are decimal strings. Raw USDC uses six decimals.</p>
    </section>
    <section className="copy-card copy-section">
      <h2><LockKeyhole size={19} /> No trading from the API</h2><p>API sessions can&apos;t start copying or sign; use the browser. The API session authorizes strategy settings and reads, and cannot transfer assets or fund an account.</p>
      <Link className="text-link" href="/trade-proofs/reconciliation-api">Receipt evidence API <ArrowUpRight size={15} /></Link>
    </section>
  </div>;
}
