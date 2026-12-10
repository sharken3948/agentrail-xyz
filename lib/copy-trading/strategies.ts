import "server-only";

import { updateRecord, type AtomicStore } from "@/lib/storage/atomic";
import { executionBusy, transition, type CopyExecution, type CopyDecision, type Strategy, type StrategyRecord } from "./model";

export const compareSignals = (a: { block: number; logIndex: number }, b: { block: number; logIndex: number }) =>
  a.block - b.block || a.logIndex - b.logIndex;

const key = (wallet: string) => "copy-strategy:" + wallet.toLowerCase();
type Settings = Pick<Strategy, "trader" | "allocationRaw" | "tradeLimitRaw">;
type Change = { revision: number } & ({ settings: Settings } | { action: string });

export function createStrategies(store: AtomicStore) {
  return {
    async read(wallet: string): Promise<StrategyRecord | null> {
      const { value } = await store.read(key(wallet));
      return value ? JSON.parse(value) as StrategyRecord : null;
    },
    change(wallet: string, input: Change) {
      return updateRecord<StrategyRecord | null>(store, key(wallet), (value, time) => {
        const old = value as StrategyRecord | null;
        const prior = old?.strategy;
        if (executionBusy(old?.execution) && !("action" in input && input.action === "stop")) return { result: null };
        if ((prior?.revision ?? 0) !== input.revision) return { result: null };

        let strategy: Strategy;
        if ("settings" in input) {
          const { settings } = input;
          if (prior && prior.trader === settings.trader && prior.allocationRaw === settings.allocationRaw &&
              prior.tradeLimitRaw === settings.tradeLimitRaw && prior.status !== "stopped") return { result: old };
          strategy = { ...settings, status: "draft", updatedAt: time, revision: input.revision + 1 };
        } else {
          const status = prior && transition(prior.status, input.action);
          if (!prior || !status) return { result: null };
          if (status === prior.status) return { result: old };
          strategy = { ...prior, status, updatedAt: time, revision: input.revision + 1 };
        }
        const event = { status: strategy.status, trader: strategy.trader, time };
        const execution = old?.execution;
        const record: StrategyRecord = { ...old, strategy, activity: [event, ...old?.activity ?? []].slice(0, 30),
          ...(executionBusy(execution) && { execution: { ...execution!, status: "stopping", updatedAt: time } }) };
        return { result: record, value: record };
      });
    },
    startExecution(wallet: string, revision: number, grant: Pick<CopyExecution, "grantVersion" | "expiresAt">) {
      return updateRecord<StrategyRecord | null>(store, key(wallet), (value, time) => {
        const old = value as StrategyRecord | null;
        if (!old || old.strategy.revision !== revision || executionBusy(old.execution) || grant.expiresAt <= time) return { result: null };
        const strategy = { ...old.strategy, status: "monitoring" as const, updatedAt: time, revision: revision + 1 };
        const record: StrategyRecord = { ...old, strategy,
          execution: { ...grant, revision: strategy.revision, status: "queued", updatedAt: time },
          activity: [{ time, status: strategy.status, trader: strategy.trader }, ...old.activity].slice(0, 30) };
        return { result: record, value: record };
      });
    },
    markExecution(wallet: string, revision: number, status: "running" | "stopped" | "failed", reason?: string) {
      return updateRecord<boolean>(store, key(wallet), (value, time) => {
        const old = value as StrategyRecord | null;
        const execution = old?.execution;
        if (!old || execution?.revision !== revision || !executionBusy(execution) ||
            status === "running" && (execution.status === "stopping" || execution.expiresAt <= time)) return { result: false };
        const ending = status !== "running";
        const strategy = ending && old.strategy.status !== "stopped" ?
          { ...old.strategy, status: "stopped" as const, revision: old.strategy.revision + 1, updatedAt: time } : old.strategy;
        return { result: true, value: { ...old, strategy, execution: { ...execution, status, updatedAt: time, reason },
          activity: strategy === old.strategy ? old.activity :
            [{ time, status: strategy.status, trader: strategy.trader }, ...old.activity].slice(0, 30) } };
      });
    },
    recordDecision(wallet: string, decision: CopyDecision, prior?: CopyDecision, sourceExpiresAt = Infinity) {
      return updateRecord<CopyDecision | null>(store, key(wallet), (value, time) => {
        const record = value as StrategyRecord | null;
        if (record?.strategy.status !== "monitoring" || record.strategy.revision !== decision.revision ||
            record.strategy.trader !== decision.trader) return { result: null };
        const previous = record.decisions?.[0];
        const replace = prior && previous?.id === decision.id && previous.checkedAt === prior.checkedAt &&
          previous.quote && (time >= previous.quote.expiresAt * 1000 ||
            decision.status === "rejected" && decision.checkedAt >= sourceExpiresAt);
        if (!replace && (prior || previous?.revision === decision.revision && compareSignals(decision, previous) <= 0)) {
          return { result: null };
        }
        if (decision.quote && time >= decision.quote.expiresAt * 1000) return { result: null };
        const history = replace ? record.decisions?.slice(1) : record.decisions;
        return { result: decision, value: { ...record, decisions: [decision, ...history ?? []].slice(0, 30) } };
      });
    },
  };
}
