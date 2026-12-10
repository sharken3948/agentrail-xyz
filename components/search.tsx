"use client";

import { ArrowRight, Search } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useRef, useState, useTransition, type FormEvent } from "react";
import { baseAddressError } from "@/lib/wallets/model";

const walletEvidencePath = "/trade-proofs/wallets";

export function WalletSearch({ withBounds = false, wallet = "", from = "", to = "", initialError = null }: {
  withBounds?: boolean; wallet?: string; from?: string; to?: string; initialError?: string | null;
}) {
  const router = useRouter();
  const walletInput = useRef<HTMLInputElement>(null);
  const id = useId();
  const [validation, setValidation] = useState(false);
  const [address, setAddress] = useState(wallet);
  const [pending, startTransition] = useTransition();
  const error = validation ? baseAddressError(address) : initialError;
  const label = withBounds ? "Scan address" : "Inspect Wallet";

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const data = new FormData(event.currentTarget);
    const value = String(data.get("wallet") ?? "");
    setAddress(value);
    setValidation(true);
    if (baseAddressError(value)) {
      walletInput.current?.focus();
      return;
    }
    const query = new URLSearchParams({ wallet: value.trim() });
    for (const name of ["from", "to"]) {
      const bound = data.get(name);
      if (typeof bound === "string" && bound !== "") query.set(name, bound);
    }
    const href = walletEvidencePath + "?" + query;
    startTransition(() => {
      if (href === window.location.pathname + window.location.search) router.refresh();
      else router.push(href);
    });
  }

  const input = <div className="search-field wallet-input">
    {!withBounds && <Search size={19} aria-hidden />}
    <input id={id} ref={walletInput} aria-label={withBounds ? undefined : "Base wallet address"} name="wallet"
      placeholder={withBounds ? "0x…" : "Enter a Base wallet address (0x…)"} value={address}
      onChange={event => { setAddress(event.target.value); if (initialError) setValidation(true); }}
      onBlur={() => { if (address.trim()) setValidation(true); }}
      aria-invalid={error ? true : undefined} aria-describedby={error ? id + "-error" : undefined}
      autoComplete="off" autoCapitalize="none" spellCheck={false} required />
  </div>;
  const button = <button className="primary" type="submit" disabled={pending}>
    {pending ? "Looking up wallet…" : label}{!withBounds && <ArrowRight size={17} aria-hidden />}
  </button>;

  return <form className={withBounds ? "b20-form wallet-form" : undefined} action={walletEvidencePath} noValidate onSubmit={submit}>
    {withBounds ? <>
      <div><label htmlFor={id}>Base address</label>{input}</div>
      <div><label htmlFor={id + "-from"}>From block</label><div className="search-field">
        <input id={id + "-from"} name="from" inputMode="numeric" defaultValue={from} />
      </div></div>
      <div><label htmlFor={id + "-to"}>To block</label><div className="search-field">
        <input id={id + "-to"} name="to" inputMode="numeric" defaultValue={to} />
      </div></div>
      {button}
    </> : <div className="hero-search">{input}{button}</div>}
    <div className="wallet-search-feedback">
      <div id={id + "-error"} aria-live="polite">{error}</div>
      <div className="sr-only" role="status">{pending ? "Looking up finalized Base evidence." : ""}</div>
    </div>
  </form>;
}
