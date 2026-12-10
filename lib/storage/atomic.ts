import "server-only";

export type Snapshot = { value: string | null; time: number };

// Each operation is linearizable on a single key. Time and expiry come from the same backend.
export interface AtomicStore {
  read(key: string): Promise<Snapshot>;
  swap(key: string, expected: string | null, value: string | null, ttlMs?: number, before?: number): Promise<boolean>;
}

export function createMemoryStore(now = Date.now): AtomicStore {
  const entries = new Map<string, { value: string; expires: number }>();
  let nextSweep = 0;
  function read(key: string) {
    const time = now();
    if (time >= nextSweep) {
      for (const [name, entry] of entries) if (entry.expires <= time) entries.delete(name);
      nextSweep = time + 60_000;
    }
    const entry = entries.get(key);
    return { time, value: entry && entry.expires > time ? entry.value : null };
  }
  return {
    async read(key) { return read(key); },
    async swap(key, expected, value, ttlMs, before) {
      const current = read(key);
      if (current.value !== expected || before !== undefined && current.time >= before) return false;
      if (value === null) entries.delete(key);
      else entries.set(key, { value, expires: ttlMs === undefined ? Infinity : current.time + ttlMs });
      return true;
    },
  };
}

type Decision<T> = { result: T } | { result: T; value: unknown; ttlMs?: number; before?: number };

export async function updateRecord<T>(
  store: AtomicStore, key: string, decide: (current: unknown, time: number) => Decision<T>,
): Promise<T> {
  const deadline = performance.now() + 4_000;
  for (let attempt = 0; attempt < 16 && performance.now() < deadline; attempt++) {
    const { value, time } = await store.read(key);
    const next = decide(value === null ? null : JSON.parse(value), time);
    if (!("value" in next)) return next.result;
    const encoded = next.value === null ? null : JSON.stringify(next.value);
    if (await store.swap(key, value, encoded, next.ttlMs, next.before)) return next.result;
  }
  throw new Error("Storage contention.");
}
