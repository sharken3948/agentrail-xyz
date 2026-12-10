import "server-only";

import type { RefreshJobs } from "./jobs";

type Evidence = Awaited<ReturnType<RefreshJobs["publicEvidence"]>>;

export function createPublicWalletReader(now = Date.now) {
  const jobsCaches = new WeakMap<RefreshJobs, Map<string, { promise: Promise<Evidence>; until: number }>>();
  return (jobs: RefreshJobs, wallet: string, fresh = false): Promise<Evidence> => {
    if (fresh) return jobs.publicEvidence(wallet);
    let cache = jobsCaches.get(jobs);
    if (!cache) jobsCaches.set(jobs, cache = new Map());
    const existing = cache.get(wallet);
    if (existing && now() < existing.until) return existing.promise;
    if (cache.size >= 87) cache.delete(cache.keys().next().value!);
    const entry = { promise: jobs.publicEvidence(wallet), until: now() + 15_000 };
    cache.set(wallet, entry);
    // Share errors briefly too, so provider failures do not cause an immediate retry storm.
    return entry.promise;
  };
}

export const readPublicWalletEvidence = createPublicWalletReader();
