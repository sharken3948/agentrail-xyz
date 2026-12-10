import { api } from "./browser-api";

type Resource = "strategy" | "positions" | "activity" | "account?view=summary" | "account?view=history" | "account?view=details";
type OwnerView = { wallet: string };
type AccountBalances = { primaryUsdcRaw: string; balanceRaw: string; allocatedRaw: string; availableRaw: string; nvdaBalanceRaw?: string };
const lifetime = 30_000;

export function createCopyReads(owner: string, request = api, now = Date.now) {
  const snapshots = new Map<Resource, { result: OwnerView; until: number }>();
  const pending = new Map<Resource, Promise<OwnerView>>();
  let balances: { result: AccountBalances; until: number } | undefined;

  function fresh<T extends OwnerView>(resource: Resource) {
    const entry = snapshots.get(resource);
    return entry && entry.until > now() ? entry.result as T : undefined;
  }

  function remember(resource: Resource, result: OwnerView) {
    if (result.wallet.toLowerCase() !== owner.toLowerCase()) throw new Error("Copy account did not match the connected wallet.");
    if (resource !== "account?view=summary" && resource !== "account?view=details") {
      snapshots.set(resource, { result, until: now() + lifetime });
    }
  }

  return {
    owner,
    fresh,
    read<T extends OwnerView>(resource: Resource, force = false): Promise<T> {
      const awaiting = pending.get(resource);
      if (awaiting) return awaiting as Promise<T>;
      const cached = !force && fresh<T>(resource);
      if (cached) return Promise.resolve(cached);
      const work = request<T>(resource, undefined, undefined, owner).then(result => {
        if (result.wallet.toLowerCase() !== owner.toLowerCase()) throw new Error("Copy account did not match the connected wallet.");
        if (pending.get(resource) !== work) return fresh<T>(resource) ?? result;
        remember(resource, result);
        return result;
      }).finally(() => { if (pending.get(resource) === work) pending.delete(resource); });
      pending.set(resource, work);
      return work;
    },
    remember<T extends OwnerView>(resource: Resource, result: T) {
      remember(resource, result);
      pending.delete(resource);
    },
    invalidate(...resources: Resource[]) {
      for (const resource of resources) { snapshots.delete(resource); pending.delete(resource); }
    },
    accountBalances() {
      return balances && balances.until > now() ? balances.result : undefined;
    },
    rememberAccountBalances(result: AccountBalances | undefined) {
      balances = result && { result, until: now() + lifetime };
    },
  };
}
