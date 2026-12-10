import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { deploymentConfig, walletRefreshStagingAllowed } from "../lib/storage/deployment";
import { postgresPool } from "../lib/storage/postgres";

const repo = fileURLToPath(new URL("../", import.meta.url));
const branch = "agentrail-staging";
const branchOrigin = /^https:\/\/agentrail-git-agentrail-staging-[a-z0-9-]+\.vercel\.app$/;
const execute = promisify(execFile);
type Env = Record<string, string | undefined>;

export function stagingConfig(env: Env) {
  if (!walletRefreshStagingAllowed(env) || env.AGENTRAIL_WALLET_REPORT_MOCK !== "1" ||
      env.AGENTRAIL_WALLET_REPORT_FIXTURE !== "1" || env.CDP_API_KEY_ID || env.CDP_API_KEY_SECRET) {
    throw new Error("Use the isolated historical mock configuration with x402 off and without CDP credentials.");
  }
  if (!branchOrigin.test(env.AGENTRAIL_ORIGIN ?? "") ||
      env.VERCEL_ENV !== undefined && (env.VERCEL_ENV !== "preview" || env.VERCEL_GIT_COMMIT_REF !== branch ||
        env.AGENTRAIL_WALLET_REPORT_STAGING_BRANCH_ORIGIN !== "1")) {
    throw new Error("Use the verified Agentrail staging branch origin and Preview target.");
  }
  const config = deploymentConfig(env);
  if (config.kind !== "hosted" || Object.values(config.features).some(Boolean) || config.pilotKeys.size) {
    throw new Error("Keep hosted beta features closed and use empty pilot credentials during report rehearsal.");
  }
  return config;
}

export async function checkWalletReportDatabase(sql: ReturnType<typeof postgresPool>) {
  const [checks] = await sql.begin("read only", tx => tx`
    select current_user = 'agentrail_runtime' as runtime_role,
      pg_catalog.to_regclass('agentrail.wallet_refresh_due') is not null as due_index,
      pg_catalog.to_regclass('agentrail.wallet_refresh_outstanding_refunds') is not null as refund_index,
      (select count(*) = 3 and bool_and(c.relrowsecurity and
          not pg_catalog.has_table_privilege(c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') and
          not pg_catalog.has_any_column_privilege(c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))
        from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'agentrail' and c.relkind = 'r' and c.relname in ('records','report_policy','reports')
      ) as private_tables,
      not exists (
        select 1 from pg_catalog.pg_roles r where r.rolname in ('anon','authenticated')
          and pg_catalog.has_schema_privilege(r.oid, 'agentrail', 'USAGE')
      ) as private_schema,
      (select bool_and(pg_catalog.has_function_privilege(f, 'EXECUTE')) from unnest(array[
        'agentrail.read_record(text,text)', 'agentrail.swap_record(text,text,text,text,bigint,bigint)',
        'agentrail.due_wallet_refresh(text,integer)', 'agentrail.wallet_refresh_refund_wallets(text,integer)'
      ]) as routines(f)) as runtime_functions
  `);
  if (!checks || !Object.values(checks).every(value => value === true)) {
    throw new Error("Verify the three Agentrail migrations and restricted runtime grants on the isolated database.");
  }
}

async function checkWorker(env: Env) {
  const scratch = env.AGENTRAIL_WALLET_REPORT_WORKER_DIR ?? "";
  if (env.VERCEL_ENV || !isAbsolute(scratch) || !/^24\./.test(process.versions.node)) {
    throw new Error("Use Node 24 on the operator workstation with an absolute worker directory.");
  }
  const path = await realpath(scratch);
  const outsideAudit = relative(await realpath(join(repo, ".agentrail", "data")), path);
  if (outsideAudit !== ".." && !outsideAudit.startsWith(".." + sep)) {
    throw new Error("Keep worker scratch separate from the checksummed input datasets.");
  }
  const directory = await stat(path);
  if (!directory.isDirectory() || (directory.mode & 0o077) !== 0 ||
      typeof process.getuid === "function" && process.getuid() !== directory.uid) {
    throw new Error("The worker directory must be private and owned by the worker user.");
  }
  try {
    await execute("python3", ["-B", "-c", [
      "import runpy, sys",
      "sys.path.insert(0, 'scripts')",
      "analysis = runpy.run_path('scripts/run-wallet-analysis.py')",
      "assert len(analysis['worker'].seed()) == 87",
      "analysis['unit'].input_data()",
      "analysis['rpc'].verified_phase('wallet-refresh-phase4d')",
    ].join("\n")], { cwd: repo, timeout: 20_000, env: { NODE_ENV: "production", PATH: env.PATH, LANG: "C.UTF-8" } });
  } catch {
    throw new Error("Verify Python and the local checksummed audit inputs before running the historical worker.");
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== "--connect" && arg !== "--worker")) {
    throw new Error("Usage: check-wallet-report-staging.ts [--connect] [--worker]");
  }
  const config = stagingConfig(process.env);
  if (args.includes("--worker")) await checkWorker(process.env);
  if (args.includes("--connect")) {
    const sql = postgresPool(config.database.url, config.database.ssl);
    try {
      await checkWalletReportDatabase(sql);
    } catch {
      throw new Error("Read-only staging database check failed. Verify the approved endpoint, TLS, migrations, and runtime role.");
    } finally { await sql.end({ timeout: 1 }); }
  }
  console.log(JSON.stringify({ config: "isolated fixture mock", database: args.includes("--connect") ? "verified read-only" : "unprobed",
    worker: args.includes("--worker") ? "local audit inputs verified" : "unprobed" }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    // Do not emit driver or subprocess diagnostics, which can contain connection details.
    const safe = error instanceof Error && !("code" in error) ? error.message : "Staging preflight failed.";
    console.error(safe);
    process.exitCode = 1;
  });
}
