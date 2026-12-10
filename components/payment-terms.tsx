"use client";

export function PaymentTerms({ offer, mode }: { offer: string | null; mode: string | null }) {
  if (!offer || offer.length > 8192) return null;
  let decoded;
  try {
    decoded = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(offer), character => character.charCodeAt(0))));
  } catch { return null; }
  const terms = decoded?.accepts?.[0];
  if (decoded?.x402Version !== 2 || terms?.scheme !== "exact" || terms.network !== "eip155:8453" ||
      typeof terms.amount !== "string" || !/^[0-9]{1,14}$/.test(terms.amount)) return null;
  const amount = terms.amount.padStart(7, "0");
  const fraction = amount.slice(-6).replace(/0+$/, "");
  return <div>
    <p><strong>{amount.slice(0, -6)}{fraction && "." + fraction} USDC on Base Mainnet</strong>
      {mode === "mock" && " (local simulation)"}</p>
    <p>This tester displays the quote. An agent submits the signed authorization using <code>PAYMENT-SIGNATURE</code>.</p>
    <details>
      <summary>Payment requirements</summary>
      <pre className="reconciliation-json" tabIndex={0} aria-label="x402 payment requirements">{JSON.stringify(decoded, null, 2)}</pre>
    </details>
  </div>;
}
