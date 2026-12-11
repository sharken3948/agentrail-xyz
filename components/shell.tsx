"use client";

import Image from "next/image";
import Link, { useLinkStatus } from "next/link";
import { usePathname } from "next/navigation";
import { Menu } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { CopyWalletControl, CopyWalletProvider, usGeoBanner } from "./copy-wallet";

const links = [
  ["/traders", "Explore Traders"],
  ["/copy", "My Copy Trading"],
  // Portfolio and Activity stay reachable at /copy/portfolio and /copy/activity but are out of the menu for the beta.
  ["/copy/account", "Wallet & Account"],
  ["/developers/agent-api", "Agent API"],
];

function NavigationLabel({ label }: { label: string }) {
  const { pending } = useLinkStatus();
  return <span aria-busy={pending || undefined}>{label}</span>;
}

export function Shell({ children, usBlocked = false }: { children: React.ReactNode; usBlocked?: boolean }) {
  const path = usePathname();
  const [openMenuPath, setOpenMenuPath] = useState<string | null>(null);
  const menuOpen = openMenuPath === path;
  const navigation = useRef<HTMLElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (menuOpen) navigation.current?.querySelector("a")?.focus();
  }, [menuOpen]);

  return (
    <CopyWalletProvider usBlocked={usBlocked}>
      <div className="shell">
        {usBlocked && <p className="geo-banner" role="note">{usGeoBanner}</p>}
        <header className="site-header" onKeyDown={event => {
          if (event.key === "Escape" && menuOpen) {
            setOpenMenuPath(null);
            menuButton.current?.focus();
          }
        }}>
          <Link className="brand flex items-center" href="/" onClick={() => setOpenMenuPath(null)}>
            <Image src="/agentrail-mark.png" width={52} height={37} alt="" unoptimized priority />
            <span>AGENTRAIL</span>
          </Link>
          <nav ref={navigation} id="site-nav" className={menuOpen ? "site-nav is-open" : "site-nav"} aria-label="Main navigation">
            {links.map(([href, label]) => {
              const active = path === href || href === "/traders" && path.startsWith("/traders/");
              const copyPage = href === "/copy" || href.startsWith("/copy/");
              return <Link key={href} href={href} prefetch={copyPage ? true : undefined}
                aria-current={active ? "page" : undefined} onClick={() => setOpenMenuPath(null)}>
                {copyPage ? <NavigationLabel label={label} /> : label}
              </Link>;
            })}
          </nav>
          <CopyWalletControl />
          <button ref={menuButton} className="menu-button" type="button" aria-label={menuOpen ? "Close navigation" : "Open navigation"} aria-expanded={menuOpen} aria-controls="site-nav" onClick={() => setOpenMenuPath(menuOpen ? null : path)}><Menu size={23} /></button>
        </header>
        <main id="main-content">{children}</main>
        <footer className="site-footer">Agentrail is a beta. Not investment advice. Not available in the US. Tokenized stocks are offered only in some regions.</footer>
      </div>
    </CopyWalletProvider>
  );
}
