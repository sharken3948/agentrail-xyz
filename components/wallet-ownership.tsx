"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { stringToHex, type Address } from "viem";
import { profileChainId, walletOwnershipPath, type AgentClaim } from "@/lib/identity/profile";

type Provider = { request(args: { method: string; params?: unknown[] }): Promise<unknown> };
const errors: Record<string, string> = {
  ORIGIN_NOT_ALLOWED: "Open Agentrail at its configured origin to sign.",
  INVALID_REQUEST: "Check the Base wallet and claim fields.",
  CHALLENGE_UNAVAILABLE: "The challenge expired or was already used. Start again.",
  BUSY: "Wallet verification is busy. Try again shortly.",
  SIGNATURE_INVALID: "The signature did not prove control of this Base wallet.",
  VERIFICATION_UNAVAILABLE: "Verification is unavailable. Start a new challenge when the service is ready.",
};

async function send(body: object): Promise<Record<string, unknown>> {
  const response = await fetch(walletOwnershipPath, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(errors[data?.error?.code] ?? "Wallet verification could not be completed.");
  return data;
}

export function WalletOwnershipForm({ wallet, claim, publish }: { wallet: Address; claim: AgentClaim | null; publish: boolean }) {
  const router = useRouter();
  const [name, setName] = useState(claim?.name ?? "");
  const [description, setDescription] = useState(claim?.description ?? "");
  const [agentId, setAgentId] = useState(claim?.agentId ?? "");
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<{ message: string; error: boolean } | null>(null);

  async function perform(publish: boolean) {
    if (pending) return;
    setStatus(null);
    setPending(true);
    try {
      const provider = (window as Window & { ethereum?: Provider }).ethereum;
      if (!provider) throw new Error("Connect a browser wallet to sign.");
      let accounts: unknown;
      let chain: unknown;
      try {
        accounts = await provider.request({ method: "eth_requestAccounts" });
        chain = await provider.request({ method: "eth_chainId" });
      } catch {
        throw new Error("The wallet connection was not approved.");
      }
      if (!Array.isArray(accounts) || typeof accounts[0] !== "string" || accounts[0].toLowerCase() !== wallet.toLowerCase()) {
        throw new Error("Select the profile wallet in your wallet extension.");
      }
      if (typeof chain !== "string" || !/^0x[0-9a-f]+$/i.test(chain) || BigInt(chain) !== BigInt(profileChainId)) {
        throw new Error("Switch the connected wallet to Base Mainnet.");
      }
      const challenge = await send({ action: "challenge", wallet, chainId: profileChainId,
        ...(publish ? { claim: { name, description, agentId } } : {}),
      });
      if (typeof challenge.message !== "string" || typeof challenge.token !== "string") {
        throw new Error("Agentrail could not prepare a challenge.");
      }
      let signature: unknown;
      try {
        signature = await provider.request({ method: "personal_sign", params: [stringToHex(challenge.message), wallet] });
      } catch {
        throw new Error("The wallet signature was not approved.");
      }
      if (typeof signature !== "string") throw new Error("The wallet did not return a signature.");
      await send({ action: "verify", token: challenge.token, signature });
      setStatus({ error: false, message: publish ? "Wallet control verified. Your self-described claim was published." : "Wallet control verified." });
      router.refresh();
    } catch (error) {
      const message = error instanceof Error && error.name === "Error" ? error.message : "Verification timed out or the service could not be reached.";
      setStatus({ error: true, message });
    } finally {
      setPending(false);
    }
  }

  return <section className="panel standalone identity-panel agent-profile-panel" aria-labelledby="verify-wallet">
    <h2 id="verify-wallet">Verify wallet control</h2>
    <p>Sign a one-time Base message with your browser wallet. Signing requests no transaction or token approval.</p>
    <button className="primary agent-profile-verify" type="button" disabled={pending} onClick={() => void perform(false)}>Verify wallet</button>
    {publish && <form className="agent-claim-form" onSubmit={event => { event.preventDefault(); void perform(true); }}>
      <fieldset disabled={pending}>
        <legend>Publish a self-described AI agent claim</legend>
        <p>The name, description, and optional registration ID are public on this Agentrail profile.</p>
        <label htmlFor="agent-claim-name">Agent name</label>
        <div className="search-field"><input id="agent-claim-name" value={name} onChange={event => setName(event.target.value)} maxLength={64} required /></div>
        <label htmlFor="agent-claim-description">Description</label>
        <div className="search-field"><input id="agent-claim-description" value={description} onChange={event => setDescription(event.target.value)} maxLength={320} /></div>
        <label htmlFor="agent-claim-id">ERC-8004 ID (optional)</label>
        <div className="search-field"><input id="agent-claim-id" value={agentId} onChange={event => setAgentId(event.target.value)} maxLength={78} inputMode="numeric" pattern="[0-9]+" /></div>
        <button className="primary agent-profile-verify" type="submit">Sign and publish claim</button>
      </fieldset>
    </form>}
    {pending && <p role="status">Follow the prompts in your wallet…</p>}
    {status && <p role={status.error ? "alert" : "status"} className={status.error ? "identity-message" : undefined}>{status.message}</p>}
  </section>;
}
