import assert from "node:assert/strict";
import test from "node:test";
import { stagingConfig } from "../scripts/check-wallet-report-staging";

const ref = "a".repeat(20);
const prod = "b".repeat(20);
const branch = "agentrail-git-agentrail-staging-fixture.vercel.app";
const worker = {
  AGENTRAIL_DEPLOYMENT: "hosted", AGENTRAIL_STORAGE: "postgres", AGENTRAIL_STORAGE_NAMESPACE: "staging-wallet-report",
  AGENTRAIL_ORIGIN: "https://" + branch, AGENTRAIL_PILOT_KEYS: "{}",
  AGENTRAIL_STAGING_SUPABASE_REF: ref, AGENTRAIL_PRODUCTION_SUPABASE_REF: prod,
  AGENTRAIL_DATABASE_URL: `postgresql://agentrail_runtime.${ref}:synthetic-password@aws-0-fixture.pooler.supabase.com:6543/postgres`,
  AGENTRAIL_X402_MODE: "off", AGENTRAIL_X402_LIVE_ENABLED: "false",
  AGENTRAIL_WALLET_REFRESH_MODE: "staging-mock", AGENTRAIL_WALLET_REFRESH_STAGING_MOCK: "1",
  AGENTRAIL_WALLET_REPORT_MOCK: "1", AGENTRAIL_WALLET_REPORT_FIXTURE: "1",
};
const preview = {
  ...worker, VERCEL_ENV: "preview", VERCEL_TARGET_ENV: "preview", VERCEL_BRANCH_URL: branch,
  VERCEL_URL: "agentrail-fixture.vercel.app", VERCEL_GIT_COMMIT_REF: "agentrail-staging",
  AGENTRAIL_WALLET_REPORT_STAGING_BRANCH_ORIGIN: "1",
};

test("preflight accepts the same isolated Supabase reference and branch origin on worker and Preview", () => {
  for (const env of [worker, preview, { ...preview, VERCEL_URL: "agentrail-replacement.vercel.app" }]) {
    const config = stagingConfig(env);
    assert.equal(config.origin, "https://" + branch);
    assert.equal(config.database.ssl.rejectUnauthorized, true);
  }
});

test("preflight rejects production targets, inherited database credentials and payment activation without revealing values", () => {
  for (const patch of [
    { VERCEL_ENV: "production" }, { VERCEL_TARGET_ENV: "production" }, { VERCEL_GIT_COMMIT_REF: "main" },
    { AGENTRAIL_PRODUCTION_SUPABASE_REF: ref }, { AGENTRAIL_STAGING_SUPABASE_REF: undefined },
    { AGENTRAIL_DATABASE_URL: worker.AGENTRAIL_DATABASE_URL.replace(ref, prod) },
    { AGENTRAIL_DATABASE_URL: worker.AGENTRAIL_DATABASE_URL.replace("agentrail_runtime", "postgres") },
    { AGENTRAIL_DATABASE_URL: worker.AGENTRAIL_DATABASE_URL.replace("pooler.supabase.com", "pooler.supabase.com.invalid") },
    { AGENTRAIL_ORIGIN: "https://agentrail-default.vercel.app" }, { VERCEL_BRANCH_URL: undefined },
    { AGENTRAIL_X402_LIVE_ENABLED: "true" }, { AGENTRAIL_WALLET_REPORT_FIXTURE: "0" },
    { CDP_API_KEY_SECRET: "synthetic-password" }, { AGENTRAIL_BETA_REPORT_GENERATION: "true" },
  ]) {
    assert.throws(() => stagingConfig({ ...preview, ...patch }),
      error => error instanceof Error && !error.message.includes("synthetic-password"));
  }
});
