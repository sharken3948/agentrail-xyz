"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { isAddressEqual, stringToHex, type Address, type EIP1193Provider } from "viem";
import { api, CopyRequestError, walletSessionFailed } from "@/lib/copy-trading/browser-api";
import { parseBaseAddress } from "@/lib/wallets/model";

export const baseChain = "0x2105";
export const injectedWallet = () => (window as Window & { ethereum?: EIP1193Provider }).ethereum;

export const usTradingNotice = "Trading is not available in the US.";
export const usGeoBanner = "Trading is not available in the US. You can browse traders and pages, but wallet actions are disabled. Agentrail is a beta and is intended only for regions where tokenized stocks are offered. Not investment advice.";

// A freshly injected wallet provider (e.g. OKX right after page load) can accept a
// non-interactive read and never answer it. Without a bound, the pending request keeps
// the enclosing action's `loading` state true forever and freezes the UI until a reload.
// These reads require no user approval, so a short timeout turns a permanent hang into a
// recoverable error; the restore listeners retry once the provider is ready.
const walletReadTimeoutMs = 8_000;
function withWalletTimeout<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Your wallet did not respond. Unlock or reconnect it, then try again.")), walletReadTimeoutMs);
  });
  return Promise.race([request, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

const disconnectKey = "agentrail:wallet-disconnected";
const ownerKey = "agentrail:wallet-owner";
const revokeKey = "agentrail:wallet-session-revoke";
const readPreference = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
function savePreference(key: string, value?: string) {
  try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key); } catch {}
}
const emptyWallet = { account: null, chainId: null };
type Wallet = { account: Address | null; chainId: string | null };

type CopyWallet = {
  wallet: Wallet & { version: number };
  revision: { readonly current: number };
  readWallet(provider?: EIP1193Provider): Promise<Wallet>;
  busy: boolean;
  error: string;
  restoring: boolean;
  sessionStatus: "checking" | "signed-out" | "authenticated" | "unavailable";
  signIn(): Promise<void>;
  sessionExpired(): void;
  connect(): Promise<void>;
  switchToBase(): Promise<void>;
  disconnect(): void;
  usBlocked: boolean;
};

const CopyWalletContext = createContext<CopyWallet | null>(null);

export function CopyWalletProvider({ children, usBlocked = false }: { children: ReactNode; usBlocked?: boolean }) {
  const [wallet, setWallet] = useState<CopyWallet["wallet"]>({ ...emptyWallet, version: 0 });
  const [session, setSession] = useState<{ owner: Address; status: CopyWallet["sessionStatus"] } | null>(null);
  const [restoring, setRestoring] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const busyRef = useRef(false);
  const disconnected = useRef(false);
  const revision = useRef(0);
  const scan = useRef(0);
  const sessionScan = useRef(0);
  const currentWallet = useRef<Wallet>(emptyWallet);
  const previousOwner = useRef<Address | null>(null);
  const needsRevocation = useRef(false);
  const revoking = useRef<Promise<void> | null>(null);

  const readWallet = useCallback(async (provider = injectedWallet()): Promise<Wallet> => {
    if (!provider || disconnected.current) return emptyWallet;
    const [accounts, chainId] = await Promise.all([
      withWalletTimeout(provider.request({ method: "eth_accounts" })),
      withWalletTimeout(provider.request({ method: "eth_chainId" })),
    ]);
    return disconnected.current ? emptyWallet : { account: parseBaseAddress(accounts[0]), chainId };
  }, []);

  const revoke = useCallback(() => {
    if (revoking.current) return revoking.current;
    needsRevocation.current = true;
    savePreference(revokeKey, "1");
    const operation = api("logout", {}).then(() => {
      needsRevocation.current = false;
      savePreference(revokeKey);
    }).finally(() => { revoking.current = null; });
    revoking.current = operation;
    return operation;
  }, []);

  const checkCookie = useCallback(async (owner: Address, current: () => boolean) => {
    if (needsRevocation.current || readPreference(revokeKey)) await revoke();
    try {
      const result = await api<{ wallet: Address }>("session", undefined, undefined, owner);
      if (!isAddressEqual(owner, result.wallet)) {
        if (current()) await revoke();
        return false;
      }
      return true;
    } catch (failure) {
      if (!walletSessionFailed(failure)) throw failure;
      if (current() && failure instanceof CopyRequestError && failure.code === "wallet-session-mismatch") await revoke();
      return false;
    }
  }, [revoke]);

  const verify = useCallback(async (owner: Address) => {
    if (busyRef.current) return;
    const attempt = ++sessionScan.current;
    const current = () => attempt === sessionScan.current && currentWallet.current.account === owner;
    try {
      const signedIn = await checkCookie(owner, current);
      if (current()) setSession({ owner, status: signedIn ? "authenticated" : "signed-out" });
    } catch {
      if (current()) setSession(previous => previous?.owner === owner && previous.status === "authenticated" ? previous : { owner, status: "unavailable" });
    }
  }, [checkCookie]);

  const setConnection = useCallback((next: Wallet) => {
    const before = currentWallet.current;
    const changedOwner = before.account !== next.account;
    if (next.account && previousOwner.current && previousOwner.current !== next.account) {
      void revoke().catch(() => {});
    }
    if (next.account) {
      previousOwner.current = next.account;
      savePreference(ownerKey, next.account);
    }
    if (changedOwner) {
      sessionScan.current++;
      setSession(next.account ? { owner: next.account, status: "checking" } : null);
    }
    if (changedOwner || before.chainId !== next.chainId) {
      currentWallet.current = next;
      setWallet({ ...next, version: ++revision.current });
    }
    setRestoring(false);
  }, [revoke]);

  const sync = useCallback(async () => {
    const attempt = ++scan.current;
    try {
      const next = await readWallet();
      if (scan.current === attempt) setConnection(next);
    } catch {
      if (scan.current === attempt) setRestoring(false);
    }
  }, [readWallet, setConnection]);

  useEffect(() => {
    disconnected.current = readPreference(disconnectKey) === "1";
    previousOwner.current = parseBaseAddress(readPreference(ownerKey));
    let provider: EIP1193Provider | undefined;
    const changed = () => void sync();
    const providerDisconnected = () => { scan.current++; setConnection(emptyWallet); };
    const remove = () => {
      provider?.removeListener?.("accountsChanged", changed);
      provider?.removeListener?.("chainChanged", changed);
      provider?.removeListener?.("disconnect", providerDisconnected);
    };
    function restore() {
      const injected = injectedWallet();
      if (provider !== injected) {
        remove();
        provider = injected;
        provider?.on?.("accountsChanged", changed);
        provider?.on?.("chainChanged", changed);
        provider?.on?.("disconnect", providerDisconnected);
      }
      void sync();
    }
    restore();
    window.addEventListener("ethereum#initialized", restore);
    window.addEventListener("focus", restore);
    window.addEventListener("pageshow", restore);
    return () => {
      scan.current++;
      remove();
      window.removeEventListener("ethereum#initialized", restore);
      window.removeEventListener("focus", restore);
      window.removeEventListener("pageshow", restore);
    };
  }, [setConnection, sync]);

  useEffect(() => {
    if (!wallet.account || wallet.chainId !== baseChain) return;
    const owner = wallet.account;
    void verify(owner);
    const recheck = () => void verify(owner);
    window.addEventListener("focus", recheck);
    window.addEventListener("pageshow", recheck);
    const timer = window.setInterval(recheck, 60_000);
    return () => {
      window.removeEventListener("focus", recheck);
      window.removeEventListener("pageshow", recheck);
      window.clearInterval(timer);
    };
  }, [wallet.account, wallet.chainId, verify]);

  async function run(operation: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try { await operation(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "The wallet request failed."); }
    finally { busyRef.current = false; setBusy(false); }
  }

  async function requestWallet(method: "eth_requestAccounts" | "wallet_switchEthereumChain") {
    await run(async () => {
      const provider = injectedWallet();
      if (!provider) throw new Error("Open Agentrail in your wallet’s browser or install a browser wallet.");
      if (method === "eth_requestAccounts") {
        const accounts = await provider.request({ method });
        if (!parseBaseAddress(accounts[0])) throw new Error("Your wallet did not share an account.");
        disconnected.current = false;
        savePreference(disconnectKey);
      } else {
        await provider.request({ method, params: [{ chainId: baseChain }] });
      }
      await sync();
    });
    const { account, chainId } = currentWallet.current;
    if (account && chainId === baseChain) void verify(account);
  }

  function signIn() {
    if (usBlocked) return Promise.resolve();
    const connectedOwner = currentWallet.current.account;
    if (connectedOwner && session?.owner === connectedOwner && session.status === "unavailable") return verify(connectedOwner);
    return run(async () => {
      if (navigator.locks) await navigator.locks.request("agentrail:wallet-login", authenticate);
      else await authenticate();
    });

    async function authenticate() {
      const { account: owner, chainId } = currentWallet.current;
      const provider = injectedWallet();
      if (!owner || !provider || chainId !== baseChain) return;
      const attempt = ++sessionScan.current;
      setSession({ owner, status: "checking" });
      const unchanged = () => attempt === sessionScan.current && currentWallet.current.account === owner && !disconnected.current;
      async function guard() {
        const next = await readWallet(provider);
        if (!unchanged() || provider !== injectedWallet() || next.account !== owner || next.chainId !== baseChain) {
          throw new Error("Reconnect the same wallet on Base to sign in.");
        }
      }
      try {
        if (!await checkCookie(owner, unchanged)) {
          await guard();
          const challenge = await api<{ nonce: string; message: string }>("challenge", { wallet: owner, channel: "browser" });
          await guard();
          const signature = await provider.request({ method: "personal_sign", params: [stringToHex(challenge.message), owner] });
          await guard();
          const result = await api<{ wallet: Address }>("session", { nonce: challenge.nonce, signature, channel: "browser" });
          if (!unchanged() || !isAddressEqual(owner, result.wallet)) {
            await revoke();
            return;
          }
        }
        if (unchanged()) setSession({ owner, status: "authenticated" });
      } catch (failure) {
        if (unchanged()) setSession({ owner, status: "signed-out" });
        throw failure;
      }
    }
  }

  const sessionExpired = useCallback(() => {
    const owner = currentWallet.current.account;
    if (!owner) return;
    void verify(owner);
  }, [verify]);

  return <CopyWalletContext.Provider value={{
    wallet, revision, readWallet, busy, error, restoring, signIn, sessionExpired, usBlocked,
    sessionStatus: session && session.owner === wallet.account ? session.status : wallet.account ? "checking" : "signed-out",
    connect: () => usBlocked ? Promise.resolve() : requestWallet("eth_requestAccounts"),
    switchToBase: () => requestWallet("wallet_switchEthereumChain"),
    disconnect() {
      disconnected.current = true;
      savePreference(disconnectKey, "1");
      scan.current++;
      setError("");
      setConnection(emptyWallet);
      void revoke().catch(() => {});
    },
  }}>{children}</CopyWalletContext.Provider>;
}

export function useCopyWallet() {
  const context = useContext(CopyWalletContext);
  if (!context) throw new Error("Copy wallet provider is missing.");
  return context;
}

export function CopyWalletControl() {
  const { wallet: { account, chainId }, busy, restoring, error, connect, switchToBase, disconnect, usBlocked } = useCopyWallet();
  return <div className="header-wallet" id="copy-wallet" tabIndex={-1}>
    {!account ? <button className="primary" type="button" disabled={busy || restoring || usBlocked}
      title={usBlocked ? usTradingNotice : undefined} onClick={() => void connect()}>
      {usBlocked ? "Unavailable in the US" : restoring ? "Checking wallet…" : busy ? "Connecting…" : "Connect Wallet"}
    </button> : <>
      <div className="header-wallet-status" role="status">
        <span aria-label={`Connected wallet ${account}`} title={account}>{account.slice(0, 8)}…{account.slice(-4)}</span>
        <span>{chainId === baseChain ? "Base Mainnet" : "Wrong network"}</span>
      </div>
      <div className="header-wallet-actions">
        {chainId !== baseChain && <button type="button" disabled={busy} onClick={() => void switchToBase()}>Switch to Base</button>}
        <button type="button" disabled={busy} onClick={disconnect}>Disconnect</button>
      </div>
    </>}
    {error && <p className="header-wallet-error" role="alert">{error}</p>}
  </div>;
}
