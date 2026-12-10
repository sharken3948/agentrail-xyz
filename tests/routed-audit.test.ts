import assert from "node:assert/strict";
import { test } from "node:test";
import baseline from "../data/base-wallet-audit.json";
import routedAudit from "../data/routed-wallet-audit.json";

test("preserves the 24 baseline address/hash/block pairs and reconciles only the recorded verified fills", () => {
  const key = ({ wallet, hash, block }: { wallet: string; hash: string; block: number }) => [wallet.toLowerCase(), hash, block].join(":");
  assert.equal(baseline.length, 24);
  assert.deepEqual(routedAudit.replay.map(key), baseline.map(key));
  assert.deepEqual(routedAudit.transactions.map(key), baseline.map(key));
  const counts = (rows: { transfer: { classification: string; confirmed: boolean }[] }[]) =>
    rows.reduce<Record<string, number>>((all, row) => {
      assert(row.transfer.length && row.transfer.every(log => log.confirmed));
      const kinds = new Set(row.transfer.map(log => log.classification));
      assert.equal(kinds.size, 1);
      const [kind] = kinds;
      all[kind] = (all[kind] ?? 0) + 1;
      return all;
    }, {});
  assert.deepEqual(counts(baseline), { unclassified: 23, transfer: 1 });
  assert.deepEqual(counts(routedAudit.replay), { buy: 4, sell: 5, unclassified: 14, transfer: 1 });
});
