import "server-only";

import postgres from "postgres";
import type { BudgetedReportBackend } from "./report-backend";

const poolSize = 2;
const maxPendingOperations = 8;
const operationMs = 2_500;

export function postgresPool(url: string, ssl: false | { rejectUnauthorized: true; ca?: string }) {
  return postgres(url, {
    ssl, prepare: false, max: poolSize, queue_timeout: 1.5, connect_timeout: 2, query_timeout: 1.75, cancel_timeout: 1,
    idle_timeout: 10, max_lifetime: 300,
    onnotice: () => {},
  });
}

export function createPostgresStore(sql: ReturnType<typeof postgresPool>, namespace: string): BudgetedReportBackend & {
  dueWallets(limit: number): Promise<string[]>;
  refundWallets(limit: number): Promise<string[]>;
} {
  let active = 0;

  async function run<T>(operation: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
    if (active >= maxPendingOperations) throw new Error("Shared storage busy.");
    active++;
    const deadline = performance.now() + operationMs;
    const work = sql.begin("isolation level read committed read write", async tx => {
      await tx`set local statement_timeout = '1250ms'`;
      if (performance.now() >= deadline) throw new Error();
      return operation(tx);
    }).finally(() => { active--; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(reject, operationMs);
      })]);
    } catch {
      throw new Error("Shared storage unavailable.");
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async refundWallets(limit) {
      const rows = await run(tx => tx<{ wallet: string }[]>`
        select * from agentrail.wallet_refresh_refund_wallets(${namespace}, ${limit})
      `);
      return rows.map(row => row.wallet);
    },
    async dueWallets(limit) {
      const rows = await run(tx => tx<{ wallet: string }[]>`
        select * from agentrail.due_wallet_refresh(${namespace}, ${limit})
      `);
      return rows.map(row => row.wallet);
    },
    async read(key) {
      const [row] = await run(tx => tx<{ time_ms: number; value: string | null }[]>`
        select * from agentrail.read_record(${namespace}, ${key})
      `);
      if (!row || !Number.isSafeInteger(row.time_ms) || row.value !== null && typeof row.value !== "string") {
        throw new Error("Invalid shared storage response.");
      }
      return { time: row.time_ms, value: row.value };
    },
    async swap(key, expected, value, ttlMs, before) {
      const [row] = await run(tx => tx<{ swapped: boolean }[]>`
        select agentrail.swap_record(${namespace}, ${key}, ${expected}, ${value}, ${ttlMs ?? null}, ${before ?? null}) as swapped
      `);
      if (typeof row?.swapped !== "boolean") throw new Error("Invalid shared storage response.");
      return row.swapped;
    },
    async putBoundedReport(hash, value, { maxCount, maxBytes }) {
      const [row] = await run(tx => tx<{ result: string }[]>`
        select agentrail.put_report(${namespace}, ${hash}, ${value}, ${maxCount}, ${maxBytes}) as result
      `);
      const result = row?.result;
      if (result !== "saved" && result !== "exists" && result !== "full" && result !== "paused") {
        throw new Error("Invalid report storage response.");
      }
      return result;
    },
  };
}
