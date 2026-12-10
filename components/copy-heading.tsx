"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect } from "react";

const pages = [
  ["/copy", "My Copy Trading"],
  ["/copy/portfolio", "Portfolio"],
  ["/copy/activity", "Trading Activity"],
  ["/copy/account", "Wallet & Account"],
] as const;

export function CopyHeading() {
  const path = usePathname();
  const router = useRouter();
  const title = pages.find(([href]) => href === path)?.[1] ?? "Copy Trading";

  useEffect(() => {
    // The global links prefetch when visible. Warm the same shells while the mobile menu is closed.
    if (document.getElementById("site-nav")?.getClientRects().length === 0) {
      for (const [href] of pages) if (href !== window.location.pathname) router.prefetch(href);
    }
  }, [router]);

  return <header className="product-heading"><span className="copy-kicker">Base Mainnet · NVDAc copy trading · beta</span><h1>{title}</h1></header>;
}
