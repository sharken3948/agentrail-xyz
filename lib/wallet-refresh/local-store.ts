import "server-only";

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { QueueStore } from "./jobs";

// The deployment requires Node 24. Keep the optional local SQLite module
// out of the hosted dependency graph and load it only when mock mode is on.
type Parameter = string | number | null;
type Database = {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: Parameter[]): Record<string, unknown> | undefined;
    all(...params: Parameter[]): Record<string, unknown>[];
    run(...params: Parameter[]): unknown;
  };
  close(): void;
};

export function localRefreshStore(path: string, now = Date.now): QueueStore & { close(): void } {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const sqlite = process.getBuiltinModule("node:sqlite") as { DatabaseSync: new (path: string) => Database };
  const db = new sqlite.DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout=750;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER);
    CREATE INDEX IF NOT EXISTS expiry ON records(expires) WHERE expires IS NOT NULL;
  `);
  const get = db.prepare("SELECT value FROM records WHERE key = ? AND (expires IS NULL OR expires > ?)");
  const put = db.prepare(`INSERT INTO records VALUES (?, ?, ?) ON CONFLICT(key)
    DO UPDATE SET value = excluded.value, expires = excluded.expires`);
  const remove = db.prepare("DELETE FROM records WHERE key = ?");
  const sweep = db.prepare("DELETE FROM records WHERE key IN (SELECT key FROM records WHERE expires <= ? LIMIT 16)");
  const due = db.prepare(`SELECT substr(key, length('wallet-refresh:v1:') + 1) AS wallet FROM records
    WHERE key GLOB 'wallet-refresh:v1:0x*' AND expires IS NULL AND json_extract(value, '$.wakeAt') <= ?
    ORDER BY json_extract(value, '$.wakeAt'), key LIMIT ?`);
  const refundable = db.prepare(`SELECT substr(key, length('wallet-refresh:v1:') + 1) AS wallet FROM records
    WHERE key GLOB 'wallet-refresh:v1:0x*' AND expires IS NULL AND json_extract(value, '$.refundsOutstanding') > 0
    ORDER BY key LIMIT ?`);
  const valueAt = (key: string, time: number) => (get.get(key, time)?.value as string | undefined) ?? null;
  return {
    async read(key) {
      const time = now();
      return { time, value: valueAt(key, time) };
    },
    async swap(key, expected, value, ttlMs, before) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const time = now();
        const matches = (before === undefined || time < before) && valueAt(key, time) === expected;
        if (matches) {
          if (value === null) remove.run(key);
          else put.run(key, value, ttlMs === undefined ? null : time + ttlMs);
          sweep.run(time);
        }
        db.exec("COMMIT");
        return matches;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    async dueWallets(limit) { return due.all(now(), limit).map(row => row.wallet as string); },
    async refundWallets(limit) { return refundable.all(limit).map(row => row.wallet as string); },
    close() { db.close(); },
  };
}
