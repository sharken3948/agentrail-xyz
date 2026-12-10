import type { Metadata } from "next";
import { headers } from "next/headers";
import "@fontsource-variable/inter";
import "./globals.css";
import { Shell } from "@/components/shell";
import { usWalletBlock } from "@/lib/storage/deployment";

export const metadata: Metadata = {
  title: { default: "Agentrail", template: "%s | Agentrail" },
  description: "Explore verified B20 traders on Base, set your USDC limits and monitor a copy strategy.",
};

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const usBlocked = usWalletBlock((await headers()).get("x-vercel-ip-country"));
  return <html lang="en"><body><a className="skip-link" href="#main-content">Skip to content</a><Shell usBlocked={usBlocked}>{children}</Shell></body></html>;
}
