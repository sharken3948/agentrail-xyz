import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAddressEqual } from "viem";
import { deployedCopyPolicy } from "../lib/b20/copy-release";
import { managedWorkerCycle } from "../lib/copy-trading/managed-worker";
import { copyWebEnabled, copyWorkerIdentity } from "../lib/copy-trading/worker-lifecycle";
import { setTimeout as wait } from "node:timers/promises";
import { parseBaseAddress } from "../lib/wallets/model";
import { copyPreviewStorageAllowed } from "../lib/storage/deployment";
import { deployment } from "../lib/storage/runtime";
import { eligibleTrader, getMonitor, refreshCopySource, reviewCopySignal, runPilotCopy, strategies, tradingAccounts } from "../lib/copy-trading/runtime";
import { monitorClient } from "../lib/copy-trading/monitor";
import { policySender, readPilotExecutor, verifyPilotGrant, verifyPolicy } from "../lib/copy-trading/pilot-executor";
import { forkPolicyAbi } from "../lib/copy-trading/fork-authorization";
import { CopyCheckError, describeCopyError } from "../lib/copy-trading/checks";
import { copyCycleMs, finalityLevel } from "../lib/copy-trading/finality";

function verifiedBuild() {
  const identity = copyWorkerIdentity();
  const actual = createHash("sha256").update(readFileSync(process.argv[1])).digest("hex");
  if (!identity || actual !== identity.sha256) throw new Error("The worker bundle does not match the pinned SHA-256.");
  return identity;
}

async function managed() {
  const identity = verifiedBuild();
  const fee = process.env.AGENTRAIL_COPY_MAX_FEE_WEI;
  const stateEndpoint = process.env.BASE_RPC_URL?.trim();
  const finalityEndpoint = process.env.AGENTRAIL_COPY_FINALITY_RPC_URL?.trim();
  if (!copyWebEnabled(deployment) || process.env.VERCEL_ENV || process.env.AGENTRAIL_COPY_WORKER !== "1" ||
      !fee || !/^[1-9]\d{0,17}$/.test(fee) || finalityEndpoint !== "https://mainnet.base.org" ||
      !stateEndpoint || new URL(stateEndpoint).hostname === "mainnet.base.org") {
    throw new Error("Managed copy requires isolated Preview storage, distinct verified finality and state RPCs, and a fee cap.");
  }
  const key = readPilotExecutor(deployedCopyPolicy.address);
  if (!isAddressEqual(key.address, identity.executor)) throw new CopyCheckError("worker-policy-setting");
  const rpc = monitorClient(AbortSignal.timeout(10_000));
  if (!rpc) throw new CopyCheckError("worker-account-rpc");
  await verifyPolicy(rpc, deployedCopyPolicy.address);
  // 120 s with finalized (unchanged), 20 s with AGENTRAIL_FINALITY_LEVEL=latest, or AGENTRAIL_COPY_CYCLE_MS.
  const cycle = copyCycleMs();
  console.log("Copy worker settings", { finality: finalityLevel(), cycleMs: cycle });
  let turn = 0;
  for (;;) {
    const started = Date.now();
    await managedWorkerCycle(identity, key, BigInt(fee), turn++);
    await wait(Math.max(cycle / 2, cycle - (Date.now() - started)));
  }
}

async function main() {
  const [mode, ...input] = process.argv.slice(2);
  if (mode === "verify-build" && input.length === 0) {
    console.log(verifiedBuild());
    return;
  }
  if (mode === "managed" && input.length === 0) return managed();
  if (copyWebEnabled(deployment)) throw new CopyCheckError("worker-arguments");
  const owners = [...new Set(input.map(value => parseBaseAddress(value)))];
  if (process.env.AGENTRAIL_COPY_WORKER !== "1" || process.env.VERCEL_ENV === "production" ||
      deployment.kind === "hosted" && !copyPreviewStorageAllowed(deployment, { ...process.env, VERCEL_ENV: "preview" })) {
    throw new CopyCheckError("worker-disabled");
  }
  if (!["once", "run"].includes(mode) || !owners.length || owners.length > 8 || owners.includes(null)) {
    throw new CopyCheckError("worker-arguments");
  }
  const policySetting = process.env.AGENTRAIL_COPY_POLICY_ADDRESS;
  const feeSetting = process.env.AGENTRAIL_COPY_MAX_FEE_WEI;
  if (feeSetting !== undefined && !/^[1-9]\d{0,17}$/.test(feeSetting)) throw new CopyCheckError("worker-fee-setting");
  const maxBufferedFee = feeSetting === undefined ? undefined : BigInt(feeSetting);
  const policy = policySetting ? parseBaseAddress(policySetting) : null;
  if (policySetting && (!policy || owners.length !== 1 || !owners[0] || deployment.kind !== "hosted" || process.env.VERCEL_ENV)) {
    throw new CopyCheckError("worker-policy-setting");
  }
  const execution = policy && owners[0] ? await (async () => {
    const owner = owners[0]!;
    const rpc = monitorClient(AbortSignal.timeout(10_000));
    const stored = await tradingAccounts.read(owner);
    if (!rpc || !stored) throw new CopyCheckError("worker-account-rpc");
    await verifyPolicy(rpc, policy).catch(() => { throw new CopyCheckError("worker-policy-rpc"); });
    const executor = readPilotExecutor(owner);
    const [grant, block] = await Promise.all([
      rpc.readContract({ address: policy, abi: forkPolicyAbi, functionName: "grants", args: [stored.account.address] }),
      rpc.getBlock(),
    ]).catch(() => { throw new CopyCheckError("worker-grant-rpc"); });
    verifyPilotGrant(grant, executor.address, block.timestamp);
    console.log("Dedicated copy executor", executor.address);
    return { policy, executor: executor.address, expiresAt: Number(grant[1]) * 1000,
      prepare: policySender(executor, policy, stored.account.address, false, maxBufferedFee) };
  })() : null;
  do {
    const started = Date.now();
    let pilotSource: string | undefined;
    for (const owner of owners) {
      if (!owner) continue;
      try {
        let record = await strategies.read(owner);
        if (!record || record.execution || record.strategy.status !== "monitoring" || execution && Date.now() >= execution.expiresAt) {
          if (execution) await runPilotCopy(owner, null, execution.policy, execution.executor, execution.prepare);
          continue;
        }
        const source = parseBaseAddress(record.strategy.trader);
        if (!source) continue;
        // Retain the shared 96-scan daily limit and give its capacity to one source.
        if (pilotSource && pilotSource !== source) {
          console.log("Copy review cycle: skipped a second distinct source within the pilot budget");
          continue;
        }
        pilotSource = source;
        const current = await getMonitor(source);
        const id = current?.agentId ?? (await eligibleTrader(source))?.agentIds[0];
        const result = id ? await refreshCopySource(source, id, current) : { status: "no-source" };
        const monitor = "monitor" in result && result.monitor?.status === "checked" ? result.monitor : null;
        if (execution) {
          for (let reviewed = 0; reviewed < 3; reviewed++) {
            const step = await runPilotCopy(owner, monitor, execution.policy, execution.executor, execution.prepare,
              review => console.log("Copy review deferred", review));
            if (step?.decision.status === "rejected") {
              const { id, revision, reason } = step.decision;
              console.log("Copy review rejected", { id, revision, reason });
            }
            if (!step || step.order && !["confirmed", "failed"].includes(step.order.status)) break;
          }
        } else if (monitor) {
          record = await strategies.read(owner);
          for (let reviewed = 0; record?.strategy.trader === source.toLowerCase() && reviewed < 3; reviewed++) {
            const decision = await reviewCopySignal(owner, record, monitor);
            if (!decision) break;
            record = { ...record, decisions: [decision, ...record.decisions ?? []] };
          }
        }
        console.log("Copy review cycle:", result.status);
      } catch (error) {
        console.log("Copy review cycle failed", describeCopyError(error));
      }
    }
    // An active grant lasts an hour at most. Poll it faster within the same
    // daily admission limit, so Base finality and review cadence fit signal freshness.
    const interval = execution && Date.now() < execution.expiresAt ? 120_000 : 930_000;
    if (mode === "run") await wait(Math.max(60_000, started + interval - Date.now()));
  } while (mode === "run");
}
main().catch(error => {
  console.error("Copy worker startup failed", describeCopyError(error));
  process.exitCode = 1;
});
