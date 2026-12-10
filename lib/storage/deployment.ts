type Env = Record<string, string | undefined>;

export type BetaFeatures = {
  liveScans: boolean;
  reportGeneration: boolean;
  walletSigning: boolean;
  identityPublication: boolean;
};

export type PilotCredential = { key: string; capabilities: readonly (keyof BetaFeatures)[] };

const flags = {
  liveScans: "AGENTRAIL_BETA_LIVE_SCANS",
  reportGeneration: "AGENTRAIL_BETA_REPORT_GENERATION",
  walletSigning: "AGENTRAIL_BETA_WALLET_SIGNING",
  identityPublication: "AGENTRAIL_BETA_IDENTITY_PUBLICATION",
} as const;

function flag(env: Env, key: string, fallback: boolean) {
  const value = env[key];
  if (value === undefined) return fallback;
  if (value === "true" || value === "false") return value === "true";
  throw new Error(`Set ${key} to true or false.`);
}

function budget(env: Env, key: string, fallback: number, maximum: number) {
  const value = env[key];
  if (value === undefined) return fallback;
  if (/^[1-9][0-9]{0,9}$/.test(value) && Number(value) <= maximum) return Number(value);
  throw new Error(`Invalid ${key} budget.`);
}

function httpsUrl(value: string | undefined, key: string) {
  try {
    if (value && value === value.trim()) {
      const url = new URL(value);
      if (url.protocol === "https:" && !url.username && !url.password && !url.hash &&
          !/^(?:localhost|127\.|0\.0\.0\.0$|\[)/i.test(url.hostname)) return url;
    }
  } catch { /* Configuration errors must omit endpoint values. */ }
  throw new Error(`Configure a valid HTTPS ${key}.`);
}

export function walletRefreshStagingAllowed(env: Env = process.env) {
  return env.AGENTRAIL_DEPLOYMENT === "hosted" && env.AGENTRAIL_WALLET_REFRESH_MODE === "staging-mock" &&
    env.AGENTRAIL_WALLET_REFRESH_STAGING_MOCK === "1" && /^staging-[a-z0-9-]+$/.test(env.AGENTRAIL_STORAGE_NAMESPACE ?? "") &&
    env.VERCEL_ENV !== "production" && env.VERCEL_TARGET_ENV !== "production" &&
    env.AGENTRAIL_X402_MODE === "off" && env.AGENTRAIL_X402_LIVE_ENABLED === "false";
}

export function configuredOrigin(env: Env = process.env) {
  if (env.VERCEL_ENV !== "preview" || !env.VERCEL_URL) return env.AGENTRAIL_ORIGIN;
  if (env.AGENTRAIL_WALLET_REPORT_STAGING_BRANCH_ORIGIN === "1" && walletRefreshStagingAllowed(env) &&
      env.AGENTRAIL_WALLET_REPORT_MOCK === "1") {
    const branchHost = env.VERCEL_BRANCH_URL ?? "";
    if (!/^[a-z0-9-]+-git-[a-z0-9-]+\.vercel\.app$/.test(branchHost) ||
        env.AGENTRAIL_ORIGIN !== "https://" + branchHost) return undefined;
    return env.AGENTRAIL_ORIGIN;
  }
  return "https://" + env.VERCEL_URL;
}

function databaseSettings(env: Env) {
  const namespace = env.AGENTRAIL_STORAGE_NAMESPACE ?? "";
  if (!/^[a-z0-9-]{3,40}$/.test(namespace)) throw new Error("Configure AGENTRAIL_STORAGE_NAMESPACE.");
  const url = env.AGENTRAIL_DATABASE_URL ?? "";
  try {
    const parsed = new URL(url);
    if (url === url.trim() && parsed.protocol === "postgresql:" &&
        /^agentrail_runtime(?:\.[a-z0-9]+)?$/.test(parsed.username) && parsed.password &&
        parsed.hostname && parsed.port === "6543" && /^\/[a-z][a-z0-9_]{0,62}$/.test(parsed.pathname) && !parsed.search && !parsed.hash) {
      const ca = env.AGENTRAIL_DATABASE_CA;
      if (ca !== undefined && !/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----\s*$/.test(ca)) {
        throw new Error();
      }
      return { url, namespace, ssl: { rejectUnauthorized: true as const, ca } };
    }
  } catch { /* Do not expose credentials in configuration errors. */ }
  throw new Error("Configure AGENTRAIL_DATABASE_URL and optional AGENTRAIL_DATABASE_CA for the transaction pooler.");
}

function verifyStagingDatabase(env: Env, url: string) {
  const validRef = /^[a-z0-9]{20}$/;
  const staging = env.AGENTRAIL_STAGING_SUPABASE_REF ?? "";
  const production = env.AGENTRAIL_PRODUCTION_SUPABASE_REF;
  if (!validRef.test(staging) || production !== undefined && (!validRef.test(production) || staging === production)) {
    throw new Error("Provide the approved isolated Supabase reference, distinct from production.");
  }
  const endpoint = new URL(url);
  if (endpoint.username !== "agentrail_runtime." + staging ||
      !/^aws-\d+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(endpoint.hostname)) {
    throw new Error("Use the approved staging project's Supavisor runtime credential.");
  }
}

function verifyProductionDatabase(env: Env, url: string) {
  const validRef = /^[a-z0-9]{20}$/;
  const production = env.AGENTRAIL_PRODUCTION_SUPABASE_REF ?? "";
  const staging = env.AGENTRAIL_STAGING_SUPABASE_REF;
  if (!validRef.test(production) || staging !== undefined && (!validRef.test(staging) || staging === production)) {
    throw new Error("Provide the approved production Supabase reference, distinct from staging.");
  }
  const endpoint = new URL(url);
  if (endpoint.username !== "agentrail_runtime." + production ||
      !/^aws-\d+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(endpoint.hostname)) {
    throw new Error("Use the approved production project's Supavisor runtime credential.");
  }
}

export function copyPreviewStorageAllowed(config: DeploymentConfig, env: Env = process.env) {
  if (env.VERCEL_ENV !== "preview") return true;
  if (config.kind !== "hosted" || !config.database.namespace.startsWith("staging-")) return false;
  try {
    verifyStagingDatabase(env, config.database.url);
    return true;
  } catch {
    return false;
  }
}

// Production copy storage: the live namespace must use the prod- prefix (never a
// staging- namespace) and the database credential must be the approved production
// Supabase project's runtime pooler, pinned to AGENTRAIL_PRODUCTION_SUPABASE_REF and
// distinct from staging. Any mismatch fails closed so the copy lifecycle stays off.
export function copyProductionStorageAllowed(config: DeploymentConfig, env: Env = process.env) {
  if (config.kind !== "hosted" || !config.database.namespace.startsWith("prod-")) return false;
  try {
    verifyProductionDatabase(env, config.database.url);
    return true;
  } catch {
    return false;
  }
}

// Route-surface storage gate. Production requires the verified production database;
// otherwise the preview/staging rule applies. A failure 503s the whole copy surface
// (reads included) so a misconfigured production deployment serves nothing rather
// than reading or writing the wrong database.
export function copyStorageAllowed(config: DeploymentConfig, env: Env = process.env) {
  if (env.VERCEL_ENV === "production" || env.VERCEL_TARGET_ENV === "production") {
    return copyProductionStorageAllowed(config, env);
  }
  return copyPreviewStorageAllowed(config, env);
}

// US wallet-action gate. Read-only browsing is never blocked; only wallet connect,
// fund, grant and start are. The gate is always active in production and fail-closed
// there: a US visitor, or one whose region cannot be confirmed, has wallet actions
// blocked. On preview it stays off unless armed with AGENTRAIL_US_GEO_GATE=1 for
// testing. Country comes from Vercel's x-vercel-ip-country request header.
export function usWalletBlock(country: string | null | undefined, env: Env = process.env) {
  const production = env.VERCEL_ENV === "production" || env.VERCEL_TARGET_ENV === "production";
  if (!production && env.AGENTRAIL_US_GEO_GATE !== "1") return false;
  const code = (country ?? "").trim().toUpperCase();
  if (code === "US") return true;
  return production && code === "";
}

function pilotCredentials(env: Env, enabled: boolean): ReadonlyMap<string, PilotCredential> {
  const error = "Configure AGENTRAIL_PILOT_KEYS as a JSON object of keys with explicit capabilities.";
  let input: unknown;
  try { input = JSON.parse(env.AGENTRAIL_PILOT_KEYS ?? ""); }
  catch { throw new Error(error); }
  if (typeof input !== "object" || !input || Array.isArray(input)) throw new Error(error);

  const entries = Object.entries(input) as [string, unknown][];
  if (entries.length > 25 || (enabled && !entries.length)) throw new Error(error);
  const pilots = new Map<string, PilotCredential>();
  const keys = new Set<string>();
  for (const [name, credential] of entries) {
    if (!/^[a-z][a-z0-9-]{2,39}$/.test(name) || typeof credential !== "object" || !credential ||
        Object.keys(credential).length !== 2 || !("key" in credential) || !("capabilities" in credential)) throw new Error(error);
    const { key, capabilities } = credential;
    if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key) || keys.has(key) ||
        !Array.isArray(capabilities) || !capabilities.length || new Set(capabilities).size !== capabilities.length ||
        !capabilities.every((value): value is keyof BetaFeatures => typeof value === "string" && Object.hasOwn(flags, value))) {
      throw new Error(error);
    }
    keys.add(key);
    pilots.set(name, { key, capabilities: [...capabilities].sort() });
  }
  return pilots;
}

export function deploymentConfig(env: Env = process.env) {
  const kind = env.AGENTRAIL_DEPLOYMENT ?? (env.NODE_ENV === "production" ? undefined : "local");
  if (kind !== "local" && kind !== "hosted") throw new Error("Set AGENTRAIL_DEPLOYMENT to local or hosted.");
  const local = kind === "local";
  const features: BetaFeatures = {
    liveScans: flag(env, flags.liveScans, local),
    reportGeneration: flag(env, flags.reportGeneration, local),
    walletSigning: flag(env, flags.walletSigning, local),
    identityPublication: flag(env, flags.identityPublication, local),
  };
  if (local) {
    if (env.VERCEL_ENV === "preview" || env.VERCEL_ENV === "production") {
      throw new Error("Vercel preview and production require AGENTRAIL_DEPLOYMENT=hosted.");
    }
    if (env.AGENTRAIL_STORAGE !== undefined && env.AGENTRAIL_STORAGE !== "local" ||
        env.AGENTRAIL_ORIGIN !== undefined && !/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(env.AGENTRAIL_ORIGIN)) {
      throw new Error("Local Agentrail requires local storage and a loopback origin.");
    }
    return { kind, features, production: env.NODE_ENV === "production" } as const;
  }

  const expectedOrigin = configuredOrigin(env);
  const origin = httpsUrl(expectedOrigin, "AGENTRAIL_ORIGIN");
  if (origin.origin !== expectedOrigin || (env.VERCEL_ENV === "preview" &&
      (!env.VERCEL_URL?.endsWith(".vercel.app") || origin.port ||
        env.AGENTRAIL_ORIGIN !== undefined && env.AGENTRAIL_ORIGIN !== expectedOrigin))) {
    throw new Error("Set AGENTRAIL_ORIGIN to the exact HTTPS origin, or use the Vercel preview deployment URL.");
  }
  if (env.AGENTRAIL_STORAGE !== "postgres") throw new Error("Hosted Agentrail requires AGENTRAIL_STORAGE=postgres.");
  const database = databaseSettings(env);
  if (walletRefreshStagingAllowed(env) && env.AGENTRAIL_WALLET_REPORT_FIXTURE === "1") {
    verifyStagingDatabase(env, database.url);
  }
  const pilotKeys = pilotCredentials(env, Object.values(features).some(Boolean));
  if (env.AGENTRAIL_X402_MODE !== "off" || env.AGENTRAIL_X402_LIVE_ENABLED !== "false") {
    throw new Error("Hosted beta requires x402 explicitly off.");
  }
  if (features.liveScans || features.walletSigning) {
    httpsUrl(env.BASE_RPC_URL, "BASE_RPC_URL");
  }
  const reports = {
    perDay: budget(env, "AGENTRAIL_BETA_REPORTS_PER_DAY", 100, 1000),
    maxCount: budget(env, "AGENTRAIL_BETA_MAX_REPORTS", 512, 10_000),
    maxBytes: budget(env, "AGENTRAIL_BETA_MAX_REPORT_BYTES", 32 * 1024 * 1024, 512 * 1024 * 1024),
  };
  return { kind, features, host: origin.host, origin: origin.origin, database, pilotKeys, reports } as const;
}

export type DeploymentConfig = ReturnType<typeof deploymentConfig>;
