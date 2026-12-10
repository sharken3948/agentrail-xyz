import "server-only";

import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AtomicStore } from "../storage/atomic";
import { deployment, localDataDir, pilot } from "../storage/runtime";
import { hostedReportKey, type BudgetedReportBackend, type ReportBudget } from "../storage/report-backend";
import { isRecord } from "../identity/profile";
import { canonicalReportJson, maxReportBytes, reportHashPattern, verifyProofReport, type ProofReport } from "./report";

export interface ProofReportStore {
  get(hash: string): Promise<ProofReport | null>;
  put(envelope: ProofReport): Promise<"saved" | "full" | "paused">;
}

export function createProofReportStore(root: string, capacity = 512): ProofReportStore {
  let queue: Promise<unknown> = Promise.resolve();
  async function get(hash: string) {
    if (!reportHashPattern.test(hash)) return null;
    let file;
    try {
      file = await open(join(root, hash + ".json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") return null;
      throw error;
    }

    try {
      const stat = await file.stat();
      const { size } = stat;
      if (!stat.isFile() || size > maxReportBytes) throw new Error("Invalid stored report.");
      const contents = Buffer.alloc(size + 1);
      let used = 0;
      while (used < contents.length) {
        const { bytesRead } = await file.read(contents, used, contents.length - used, used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      if (used !== size) throw new Error("Invalid stored report.");
      const result = verifyProofReport(JSON.parse(contents.toString("utf8", 0, used)), hash);
      if (!result.ok) throw new Error("Invalid stored report.");
      return result.envelope;
    } finally {
      await file.close();
    }
  }

  async function save(envelope: ProofReport): Promise<"saved" | "full"> {
    if (!verifyProofReport(envelope).ok) throw new Error("Invalid report.");
    if (await get(envelope.contentHash)) return "saved";
    await mkdir(root, { recursive: true, mode: 0o700 });
    const reports = await readdir(root);
    if (reports.filter(name => name.endsWith(".json") && reportHashPattern.test(name.slice(0, -5))).length >= capacity) return "full";
    const destination = join(root, envelope.contentHash + ".json");
    const temporary = destination + "." + randomBytes(12).toString("hex") + ".tmp";
    try {
      await writeFile(temporary, canonicalReportJson(envelope), { flag: "wx", mode: 0o600 });
      try {
        await link(temporary, destination);
      } catch (error) {
        if (!isRecord(error) || error.code !== "EEXIST" || !await get(envelope.contentHash)) throw error;
      }
    } finally {
      await unlink(temporary).catch(() => {});
    }
    return "saved";
  }

  return {
    get,
    put(envelope) {
      const pending = queue.then(() => save(envelope));
      queue = pending.catch(() => {});
      return pending;
    },
  };
}

export function createSharedProofReportStore(backend: AtomicStore,
  budget?: { backend: BudgetedReportBackend; limits: ReportBudget }): ProofReportStore {
  const key = budget ? hostedReportKey : (hash: string) => "report:" + hash;
  async function get(hash: string) {
    if (!reportHashPattern.test(hash)) return null;
    const { value } = await backend.read(key(hash));
    if (value === null) return null;
    if (Buffer.byteLength(value) > maxReportBytes) throw new Error("Invalid stored report.");
    const result = verifyProofReport(JSON.parse(value), hash);
    if (!result.ok) throw new Error("Invalid stored report.");
    return result.envelope;
  }
  return {
    get,
    async put(envelope) {
      if (!verifyProofReport(envelope).ok) throw new Error("Invalid report.");
      const { contentHash } = envelope;
      const encoded = canonicalReportJson(envelope);
      if (budget) {
        const result = await budget.backend.putBoundedReport(contentHash, encoded, budget.limits);
        if (result !== "exists") return result;
      } else if (await backend.swap(key(contentHash), null, encoded)) return "saved";
      if (!await get(contentHash)) throw new Error("Stored report unavailable.");
      return "saved";
    },
  };
}

const processState = globalThis as typeof globalThis & { agentrailProofStore?: ProofReportStore };
export const proofReportStore = processState.agentrailProofStore ??= deployment.kind === "hosted" && pilot.mode === "shared" ?
  createSharedProofReportStore(pilot.store, { backend: pilot.store, limits: deployment.reports }) :
  createProofReportStore(join(localDataDir, "proof-reports"));

export async function readPublicProofReport(hash: string, store = proofReportStore, publishIdentity = deployment.features.identityPublication) {
  const report = await store.get(hash);
  return report?.report.identity && !publishIdentity ? null : report;
}
