import "server-only";

import { join } from "node:path";
import { createMemoryStore } from "./atomic";
import { createPostgresStore, postgresPool } from "./postgres";
import { deploymentConfig, type DeploymentConfig } from "./deployment";

export function pilotBackend(env: Record<string, string | undefined> = process.env, config: DeploymentConfig = deploymentConfig(env)) {
  if (config.kind === "local") {
    const epoch = Date.now() - performance.now();
    return { mode: "local", store: createMemoryStore(() => Math.floor(epoch + performance.now())) } as const;
  }
  const sql = postgresPool(config.database.url, config.database.ssl);
  return { mode: "shared", store: createPostgresStore(sql, config.database.namespace) } as const;
}

export const deployment = deploymentConfig();
const runtime = globalThis as typeof globalThis & { agentrailPilotBackend?: ReturnType<typeof pilotBackend> };
export const pilot = runtime.agentrailPilotBackend ??= pilotBackend(process.env, deployment);
export const localDataDir = process.env.AGENTRAIL_LOCAL_DATA_DIR || join(process.cwd(), ".agentrail");
