import { spawn } from "node:child_process";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { refreshRuntime } from "../lib/wallet-refresh/runtime";
import { localDataDir } from "../lib/storage/runtime";
import type { Checkpoint, Header, WorkerResult } from "../lib/wallet-refresh/model";
import { parseBaseAddress } from "../lib/wallets/model";
import { mockRefundHash } from "../lib/wallet-refresh/settlement";
import type { Hex } from "viem";

const maxOutput = 4 * 1024 * 1024;
const workerDir = process.env.AGENTRAIL_WALLET_REFRESH_WORKER_DIR ??
  join(localDataDir, "data", "wallet-refresh-phase4a", "worker");
const reportDir = process.env.AGENTRAIL_WALLET_REPORT_WORKER_DIR ??
  join(localDataDir, "data", "wallet-refresh-phase4e", "worker");

function reportPayment(status: string, accepted: readonly string[]) {
  console.log(status);
  if (!accepted.includes(status)) process.exitCode = status === "pending" ? 2 : 1;
}

function bridge(args: string[], input?: unknown, script = "wallet-refresh-worker.py"): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-B", join(process.cwd(), "scripts", script), ...args], {
      stdio: ["pipe", "pipe", "ignore"],
      env: { NODE_ENV: "production", PATH: process.env.PATH, LANG: "C.UTF-8", ALCHEMY_API_KEY: process.env.ALCHEMY_API_KEY },
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), 72_000);
    child.stdout.on("data", (part: Buffer) => {
      bytes += part.length;
      if (bytes > maxOutput) child.kill("SIGKILL");
      else chunks.push(part);
    });
    child.stdin.on("error", () => {});
    child.once("error", reject);
    child.once("close", code => {
      clearTimeout(timer);
      if (code !== 0 || bytes > maxOutput) return reject(new Error("Refresh engine unavailable."));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(new Error("Invalid engine output.")); }
    });
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

async function main() {
  const runtime = refreshRuntime();
  if (!runtime) throw new Error("Wallet refresh is disabled.");
  const jobs = runtime.jobs;
  const mode = process.argv[2];
  if (mode === "seed") {
    const states = await bridge(["seed"]) as Checkpoint[];
    let imported = 0;
    for (const state of states) if (await jobs.seed(state)) imported++;
    console.log(`Seeded ${imported} of ${states.length} verified wallet checkpoints.`);
    return;
  }
  if (mode !== "once" && mode !== "run") {
    if (process.env.AGENTRAIL_WALLET_REFRESH_OPERATOR !== "1" || !runtime.payments) {
      throw new Error("Operator access is required for payment recovery.");
    }
    if (mode === "refund-list") {
      for (const wallet of await jobs.refundWallets()) console.log(JSON.stringify(await jobs.refunds(wallet)));
      return;
    }
    const address = parseBaseAddress(process.argv[3])?.toLowerCase();
    const id = process.argv[4];
    const transaction = process.argv[5] as Hex | undefined;
    if (!address || !/^[0-9a-f-]{36}$/.test(id ?? "")) throw new Error("Expected wallet and job ID.");
    if (mode === "settlement-inspect") {
      const state = await jobs.settlement(address, id);
      console.log(JSON.stringify(state));
      if (!state) process.exitCode = 1;
    } else if (mode === "settlement-reconcile") {
      reportPayment(await runtime.payments.reconcile(address, id, transaction), ["confirmed", "closed"]);
    } else if (mode === "refund-inspect") {
      const state = await jobs.refunds(address, id);
      console.log(JSON.stringify(state));
      if (!state.length) process.exitCode = 1;
    }
    else if (mode === "refund-mock" && runtime.checkout?.mode === "mock") {
      const [item] = await jobs.refunds(address, id);
      if (!item) throw new Error("No outstanding mock refund.");
      const hash = mockRefundHash({ from: item.intent.recipient, to: item.intent.payer, amount: item.intent.amount });
      const reserved = await runtime.payments.refund(address, id, "reserve", hash);
      reportPayment(reserved === "reserved" ? await runtime.payments.refund(address, id, "confirm", hash) : reserved, ["refunded"]);
    } else if ((mode === "refund-reserve" || mode === "refund-confirm") && transaction) {
      const reserve = mode === "refund-reserve";
      reportPayment(await runtime.payments.refund(address, id, reserve ? "reserve" : "confirm", transaction),
        [reserve ? "reserved" : "refunded"]);
    } else throw new Error("Unknown worker command.");
    return;
  }
  do {
    try {
      for (const wallet of await jobs.due()) {
        if (runtime.payments && await jobs.claimSettlement(wallet)) {
          await runtime.payments.reconcile(wallet);
          continue;
        }
        const claim = await jobs.claim(wallet);
        if (!claim) continue;
        let result: (Header | WorkerResult) & {
          metrics?: unknown; workerWallMs?: number; workerCpuMs?: number; workerMaxRssKiB?: number;
        };
        try {
          const report = claim.job.reportTerms;
          const fixture = claim.job.period?.source === "historical-fixture" ||
            !claim.job.period && Boolean(runtime.report?.fixtureWallet);
          if (report && fixture && !runtime.report?.fixtureWallet) throw new Error("Historical replay is disabled.");
          result = await (report ?
            bridge([reportDir, ...(fixture ? ["historical-fixture"] : [])], claim, "wallet-report-worker.py") :
            bridge([workerDir], claim)) as typeof result;
        } catch {
          result = { kind: "retry", through: claim.job.verifiedThrough, reason: "unavailable" };
        }
        const accepted = await jobs.finish(wallet, claim, result);
        console.log(JSON.stringify({ job: claim.job.id, action: claim.action,
          result: "block" in result ? "pinned" : result.kind, accepted,
          metrics: result.metrics, workerWallMs: result.workerWallMs,
          workerCpuMs: result.workerCpuMs, workerMaxRssKiB: result.workerMaxRssKiB }));
      }
    } catch (error) {
      if (mode === "once") throw error;
      console.error("Wallet refresh worker will retry storage.");
    }
    if (mode === "run") await wait(3_000);
  } while (mode === "run");
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "Wallet refresh worker failed.");
  process.exitCode = 1;
});
