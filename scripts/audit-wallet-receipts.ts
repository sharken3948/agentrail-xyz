import "server-only";
import { readFile, rename, writeFile } from "node:fs/promises";
import { scanB20 } from "../lib/b20/evidence";
import { auditCounts, isWalletCandidate, type WalletAuditRow, type WalletSnapshot } from "../lib/wallets/model";

const snapshotPath = ".agentrail/wallet-snapshot.json";
const replay = process.argv.includes("--replay");
const auditPath = replay ? ".agentrail/wallet-receipts-routed.json" : ".agentrail/wallet-receipts.json";
const outputPath = replay ? ".agentrail/wallet-audit-routed.json" : ".agentrail/wallet-audit-snapshot.json";
const cap = 24;
const pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

async function run() {
  try { process.loadEnvFile(".env.local"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const { baseRpc } = await import("../lib/base/rpc");
  if (await baseRpc.getChainId() !== 8453) throw new Error("Wrong chain.");
  const snapshot = JSON.parse(await readFile(snapshotPath, "utf8")) as WalletSnapshot;
  for (const period of snapshot.periods) {
    const block = await baseRpc.getBlock({ blockNumber: BigInt(period.to) });
    if (period.hash !== block.hash) throw new Error("Snapshot block hash mismatch.");
  }
  let records: WalletAuditRow[];
  try { records = JSON.parse(await readFile(auditPath, "utf8")) as WalletAuditRow[]; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    records = [];
  }
  const sample = replay
    ? (JSON.parse(await readFile("data/base-wallet-audit.json", "utf8")) as WalletAuditRow[]).map(({ wallet, hash, block }) => ({ wallet, hash, block }))
    : snapshot.rows.filter(row => isWalletCandidate(row.role))
      .flatMap(row => row.examples.map(example => ({ wallet: row.address, ...example }))).slice(0, cap);
  const key = (row: Pick<WalletAuditRow, "wallet" | "hash" | "block">) => `${row.wallet.toLowerCase()}:${row.hash}:${row.block}`;
  const existing = new Map(records.map(row => [key(row), row]));
  for (const item of sample) {
    const prior = existing.get(key(item));
    if (prior?.query === "ok" && prior.transfer.some(row => row.confirmed)) continue;
    const block = String(item.block);
    const evidence = await scanB20(baseRpc, item.wallet, { from: block, to: block });
    const matches = evidence.status === "ok" ? evidence.rows.filter(row => row.hash === item.hash) : [];
    existing.set(key(item), { ...item, query: evidence.status, transfer: matches.map(row => ({
      asset: row.asset.symbol, confirmed: row.confirmed, amount: String(row.raw), index: row.logIndex,
      classification: row.classification.kind, reason: row.classification.reason,
    })) });
    await writeFile(auditPath + ".tmp", JSON.stringify([...existing.values()], null, 2) + "\n");
    await rename(auditPath + ".tmp", auditPath);
    if (evidence.status === "limited") {
      console.log("Rate limited during receipt audit. Resume with the same command.");
      break;
    }
    await pause(300);
  }
  const selected = sample.flatMap(item => existing.get(key(item)) ?? []);
  await writeFile(outputPath, JSON.stringify(selected, null, 2) + "\n");
  console.log(JSON.stringify(auditCounts(selected)));
}
run().catch(() => { console.error("Receipt audit stopped. Check the wallet checkpoint and configured Base RPC."); process.exitCode = 1; });
