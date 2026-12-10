import "server-only";

import { isAddressEqual, type Address } from "viem";
import { deployedCopyPolicy } from "@/lib/b20/copy-release";
import { CopyCheckError, describeCopyError } from "./checks";
import { executionBusy } from "./model";
import { monitorClient } from "./monitor";
import { liveGrant, readOwnerPolicy } from "./owner-policy";
import { policySender, readPilotExecutor } from "./pilot-executor";
import { copyJournal, eligibleTrader, getMonitor, refreshCopySource, runPilotCopy, strategies, tradingAccounts, workerLifecycle } from "./runtime";
import { guardOwnerExecution, type WorkerSlot } from "./worker-lifecycle";

const policy = deployedCopyPolicy.address;
const executor = deployedCopyPolicy.executor;

export async function managedOwnerCycle(slot: WorkerSlot, key: ReturnType<typeof readPilotExecutor>,
  maxBufferedFee: bigint, isCurrent: () => Promise<boolean>, allowScan: boolean) {
  const { owner, revision, reservedAt } = slot;
  const record = await strategies.read(owner);
  const execution = record?.execution;
  if (!record || !execution || execution.revision !== revision) {
    if (Date.now() - reservedAt > 60_000 && await isCurrent()) await workerLifecycle.release(owner, revision);
    return;
  }
  const bound = await tradingAccounts.read(owner);
  if (!bound || !isAddressEqual(key.address, executor) || isAddressEqual(owner, executor)) {
    if (await isCurrent()) await strategies.markExecution(owner, revision, "failed", "Copy wallet or executor could not be verified.");
    return;
  }
  const guard = (version: bigint) => guardOwnerExecution(owner, revision, version, isCurrent, strategies.read);
  const prepare = policySender(key, policy, bound.account.address, false, maxBufferedFee, guard);
  const guardOrder = (orderRevision: number, version: bigint) => guardOwnerExecution(owner, orderRevision, version, isCurrent, strategies.read);
  const review = (source: Awaited<ReturnType<typeof getMonitor>>) =>
    runPilotCopy(owner, source, policy, executor, prepare, info => console.log("Copy review deferred", { owner, ...info }), guardOrder);

  // An unresolved order is recovered even after Stop, revocation, expiry, or a restart.
  for (const decision of record.decisions ?? []) {
    if (decision.status !== "eligible") continue;
    const order = await copyJournal.read(owner, decision.id);
    if (order && (order.status === "awaiting-submission" || order.status === "submitted" || order.status === "unverified")) {
      await review(null);
      return;
    }
  }

  if (!await isCurrent()) return;
  if (!executionBusy(execution) || execution.status === "stopping" || execution.expiresAt <= Date.now()) {
    if (executionBusy(execution)) await strategies.markExecution(owner, revision, "stopped",
      execution.status === "stopping" ? undefined : "The grant expired.");
    await workerLifecycle.release(owner, revision);
    return;
  }
  if (!allowScan) return;
  const rpc = monitorClient(AbortSignal.timeout(8_000));
  if (!rpc) throw new CopyCheckError("worker-account-rpc");
  try {
    const evidence = await readOwnerPolicy(rpc, bound.account);
    const grant = liveGrant(evidence, record.strategy);
    if (grant.grantVersion !== execution.grantVersion) throw new CopyCheckError("grant-executor");
  } catch (error) {
    // Transport failures are retried without permitting any trade.
    if (!(error instanceof CopyCheckError) && !(error instanceof Error && "status" in error && error.status === 409)) throw error;
    if (await isCurrent()) await strategies.markExecution(owner, revision, "failed", error.message);
    return;
  }
  if (!await isCurrent() || !await strategies.markExecution(owner, revision, "running")) return;
  const source = record.strategy.trader as Address;
  const current = await getMonitor(source);
  const id = current?.agentId ?? (await eligibleTrader(source))?.agentIds[0];
  if (!id) return;
  const result = await refreshCopySource(source, id, current);
  if (!await isCurrent() || !("monitor" in result) || result.monitor?.status !== "checked") return;
  const outcome = await review(result.monitor);
  if (outcome?.decision.status === "rejected") {
    console.log("Copy review rejected", { owner, id: outcome.decision.id, reason: outcome.decision.reason });
  }
}

export async function managedWorkerCycle(identity: NonNullable<ReturnType<typeof import("./worker-lifecycle").copyWorkerIdentity>>,
  key: ReturnType<typeof readPilotExecutor>, maxBufferedFee: bigint, turn: number) {
  return workerLifecycle.withLease(identity, async isCurrent => {
    const slots = await workerLifecycle.slots();
    const selected = slots.length ? slots[turn % slots.length] : null;
    // Run the selected owner first, then handle Stop and receipt recovery for the rest.
    for (const slot of selected ? [selected, ...slots.filter(item => item !== selected)] : []) {
      if (!await isCurrent()) break;
      try { await managedOwnerCycle(slot, key, maxBufferedFee, isCurrent, slot === selected); }
      catch (error) { console.log("Copy cycle failed", { owner: slot.owner, ...describeCopyError(error) }); }
    }
  });
}
