"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { followListChanged, getFollowFeed, readFollowList, writeFollowList } from "@/lib/performance/follow-list";

export function FollowAgent({ wallet }: { wallet: string }) {
  const [following, setFollowing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    function update() {
      try { setFollowing(readFollowList().some(entry => entry.wallet === wallet)); }
      catch { setError("The follow list is unavailable in this browser."); }
    }
    update();
    window.addEventListener("storage", update);
    window.addEventListener(followListChanged, update);
    return () => {
      window.removeEventListener("storage", update);
      window.removeEventListener(followListChanged, update);
    };
  }, [wallet]);

  async function toggle() {
    setBusy(true);
    setError("");
    try {
      if (following) writeFollowList(readFollowList().filter(entry => entry.wallet !== wallet));
      else {
        const feed = await getFollowFeed(wallet);
        const entries = readFollowList();
        if (!entries.some(entry => entry.wallet === wallet)) {
          writeFollowList([...entries, { wallet: feed.wallet, baseline: feed.trades.map(trade => trade.hash) }]);
        }
      }
    } catch { setError("Could not update your follow list. Try again."); }
    finally { setBusy(false); }
  }

  return <section className="panel standalone identity-panel">
    <h2>Follow agent</h2>
    <p>Follow this wallet to check for newly available verified trades from your dashboard.</p>
    <div className="copy-controls">
      <button className="primary" type="button" disabled={busy} onClick={toggle}>{following ? "Unfollow" : "Follow agent"}</button>
      <Link className="text-link" href="/wallets/following">Followed agents</Link>
    </div>
    {error && <p role="alert">{error}</p>}
  </section>;
}
