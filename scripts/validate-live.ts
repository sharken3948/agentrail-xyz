import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireProviders, runLiveAudit } from "./live-audit";

const children = new Set<ChildProcess>();
const childEnv: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:AGENTRAIL_|CDP_|BASE_RPC_URL$|NODE_OPTIONS$|DEBUG$|PWDEBUG$)/.test(key))),
  NODE_ENV: "production",
  NEXT_TELEMETRY_DISABLED: "1",
  AGENTRAIL_X402_MODE: "off",
  AGENTRAIL_X402_LIVE_ENABLED: "false",
  AGENTRAIL_DEPLOYMENT: "local",
  AGENTRAIL_STORAGE: "local",
  AGENTRAIL_ORIGIN: "http://127.0.0.1:3000",
  CDP_API_KEY_ID: "",
  CDP_API_KEY_SECRET: "",
  BASE_RPC_URL: "http://127.0.0.1:1",
};

function launch(executable: string, args: string[], env: NodeJS.ProcessEnv) {
  // Raw tool and server output can contain URLs from their configuration or upstream errors.
  const child = spawn(executable, args, { env, stdio: "ignore", detached: true });
  children.add(child);
  const done = new Promise<boolean>(resolve => {
    child.once("close", code => { children.delete(child); resolve(code === 0); });
    child.once("error", () => { children.delete(child); resolve(false); });
  });
  return { child, done };
}

function stop(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
  if (child.pid === undefined) return;
  try { process.kill(-child.pid, signal); } catch { /* The subprocess group may already have exited. */ }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => { for (const child of children) stop(child, "SIGKILL"); process.exit(signal === "SIGINT" ? 130 : 143); });
}

async function command(executable: string, args: string[], timeout: number, env: NodeJS.ProcessEnv = childEnv) {
  const { child, done } = launch(executable, args, env);
  const timer = setTimeout(() => stop(child, "SIGKILL"), timeout);
  try { if (!await done) throw new Error("Validation step failed."); }
  finally { clearTimeout(timer); }
}

async function loopbackPort() {
  const server = createServer();
  return await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(error => error || !address || typeof address === "string" ? reject(new Error("Loopback unavailable.")) : resolve(address.port));
    });
  });
}

async function waitForOrigin(origin: string, child: ChildProcess) {
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline && child.pid && child.exitCode === null && child.signalCode === null) {
    try {
      const response = await fetch(origin + "/x402", { redirect: "error", signal: AbortSignal.timeout(1_000) });
      if (response.status === 200) {
        const page = await response.text();
        if (page.includes("payment gating is off by default")) return;
      } else await response.body?.cancel();
    } catch { /* Wait only for the bounded startup window. */ }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error("Loopback origin did not start.");
}

async function main() {
  if (process.platform !== "linux" || process.env.AGENTRAIL_PHASE18_VALIDATE !== "1" ||
      process.env.AGENTRAIL_X402_MODE !== "off" || process.env.AGENTRAIL_X402_LIVE_ENABLED !== "false") {
    console.error("Use npm run validate:live in WSL. The harness requires payment processing off.");
    process.exitCode = 1;
    return;
  }
  let providers: [string, string];
  try { providers = requireProviders(process.env.AGENTRAIL_PHASE18_RPC_A, process.env.AGENTRAIL_PHASE18_RPC_B); }
  catch {
    console.error("Validation requires two distinct HTTPS Base archive RPC hosts.");
    process.exitCode = 1;
    return;
  }
  const output = await mkdtemp(join(tmpdir(), "agentrail-live-validation-"));
  const save = (filename: string, value: unknown) =>
    writeFile(join(output, filename), JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  const summary = { source: "unrestricted-wsl-validation", rpc: "not-run", browser: "not-run", payments: "off",
    passed: false, failure: null as string | null };
  let step = "live-rpc";
  const progress = (label: string) => { step = label; console.log("Checking " + label + "…"); };
  console.log("Validation artifacts " + output);
  await save("summary.json", summary);
  try {
    progress("live-rpc");
    const audit = await runLiveAudit(providers);
    await save("rpc.json", audit);
    summary.rpc = audit.passed ? "live-verified" : "failed";
    if (!audit.passed) throw new Error("Provider evidence failed.");
    await save("summary.json", summary);

    progress("production-build");
    await command("npm", ["run", "build"], 10 * 60_000);
    const toolsDir = join(output, "tools");
    const dataDir = join(output, "local-data");
    await Promise.all([mkdir(toolsDir), mkdir(dataDir)]);
    progress("playwright-install");
    await command("npm", ["install", "--prefix", toolsDir, "--include=dev", "--ignore-scripts", "--no-save", "--no-audit", "--no-fund", "playwright@1.63.0"], 4 * 60_000);
    await command(process.execPath, [join(toolsDir, "node_modules", "playwright", "cli.js"), "install", "chromium"], 5 * 60_000);

    progress("loopback-server");
    const port = await loopbackPort();
    const origin = "http://127.0.0.1:" + port;
    const server = launch(process.execPath, [join(process.cwd(), "node_modules/next/dist/bin/next"), "start",
      "--hostname", "127.0.0.1", "--port", String(port)], {
      ...childEnv, AGENTRAIL_ORIGIN: origin, AGENTRAIL_LOCAL_DATA_DIR: dataDir, BASE_RPC_URL: providers[0],
    });
    try {
      await waitForOrigin(origin, server.child);
      progress("desktop-and-mobile-browser");
      await command(process.execPath, ["scripts/check-phase16-browser.mjs", toolsDir, origin, output], 10 * 60_000);
      summary.browser = "live-verified";
    } finally {
      stop(server.child);
      const timer = setTimeout(() => stop(server.child, "SIGKILL"), 5_000);
      try { await server.done; } finally { clearTimeout(timer); }
    }
    summary.passed = true;
  } catch {
    summary.failure = step;
    if (step === "live-rpc") summary.rpc = "failed";
    if (step === "desktop-and-mobile-browser") summary.browser = "failed";
    process.exitCode = 1;
  }
  await save("summary.json", summary);
  console.log(summary.passed ? "Read-only validation passed." :
    "Validation stopped at " + summary.failure + ". See the artifacts and WSL runbook.");
}

main().catch(() => { console.error("Unable to run validation or write its private artifacts."); process.exitCode = 1; });
