import Link from "next/link";
export function PageHeading({ title, children }: { title: string; children: React.ReactNode }) {
  return <div className="page-heading"><h1>{title}</h1><p>{children}</p></div>;
}

export function BackToRegistry() {
  return <Link href="/agents" className="back-link">‹ &nbsp; Agent Registry</Link>;
}

export function WalletAddressLink({ address }: { address: string }) {
  const midpoint = Math.floor(address.length / 2);
  return <a className="identity-link wallet-address-link" href={`https://basescan.org/address/${address}`}>{address.slice(0, midpoint)}<wbr />{address.slice(midpoint)}</a>;
}
