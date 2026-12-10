import { createWalletClient, custom, isHash, numberToHex, type Address, type EIP1193Provider, type Hash } from "viem";
import { base } from "viem/chains";
import type { AccountAction, UnsignedAccountRequest } from "./account-model";

export type WalletFollowup =
  | { action: AccountAction; requestId: Hash; awaitingWallet: true }
  | { action: AccountAction; requestId: Hash; hash: Hash };
export const followupKey = (owner: Address) => "agentrail:copy-submitted:v1:" + owner.toLowerCase();
export const followupChanged = "agentrail:copy-followup";
const supportedActions = new Set(["setup", "fund", "withdraw", "withdraw-nvdac", "revoke", "grant", "revoke-grant"]);
const prompts = new Set<string>();

export async function submitOwnerTransaction(provider: EIP1193Provider, request: UnsignedAccountRequest): Promise<Hash> {
  if (request.chainId !== base.id) throw new Error("Reconnect the owner wallet on Base.");
  const wallet = createWalletClient({ chain: base, transport: custom(provider, { retryCount: 0 }) });
  // Use the exact reviewed transaction and one wallet request. Never fall back to a second signing method.
  const hash = await wallet.request({ method: "eth_sendTransaction", params: [{
    from: request.from, to: request.to, data: request.data, value: request.value, chainId: numberToHex(base.id),
  }] });
  if (typeof hash !== "string" || !isHash(hash)) throw new Error("The wallet returned no valid transaction hash.");
  return hash;
}

export function readFollowup(owner: Address): WalletFollowup | null {
  try {
    const raw = localStorage.getItem(followupKey(owner));
    if (!raw) return null;
    const value = JSON.parse(raw) as WalletFollowup;
    return supportedActions.has(value?.action) && typeof value.requestId === "string" && isHash(value.requestId) &&
      ("hash" in value ? typeof value.hash === "string" && isHash(value.hash) : value.awaitingWallet === true) ? value : null;
  } catch { return null; }
}

export function writeFollowup(owner: Address, value: WalletFollowup | null) {
  const key = followupKey(owner);
  if (value) localStorage.setItem(key, JSON.stringify(value));
  else localStorage.removeItem(key);
  window.dispatchEvent(new Event(followupChanged));
}

export async function withWalletPrompt<T>(owner: Address, work: () => Promise<T>): Promise<T> {
  const key = followupKey(owner);
  const exclusive = async () => {
    if (prompts.has(key)) throw new Error("A wallet request is already open for this account.");
    prompts.add(key);
    try { return await work(); }
    finally { prompts.delete(key); }
  };
  if (!navigator.locks) return exclusive();
  return navigator.locks.request(key, { ifAvailable: true }, lock => {
    if (!lock) throw new Error("A wallet request is already open for this account.");
    return exclusive();
  });
}

export function walletRejected(error: unknown) {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return error.code === 4001 || error.code === "4001" || error.code === "ACTION_REJECTED" ||
    ("cause" in error && typeof error.cause === "object" && error.cause !== null && "code" in error.cause &&
      (error.cause.code === "4001" || error.cause.code === "ACTION_REJECTED"));
}
