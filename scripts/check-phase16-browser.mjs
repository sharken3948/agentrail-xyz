import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

const [root, origin = "http://localhost:3000", artifactDir] = process.argv.slice(2);
assert(root && isAbsolute(root), "Pass the absolute temporary package-install directory.");
assert.match(origin, /^http:\/\/(localhost|127\.0\.0\.1):\d+$/);
assert(!artifactDir || isAbsolute(artifactDir));
const load = createRequire(join(root, "package.json"));
const { chromium, devices } = load("playwright");
const output = artifactDir ?? await mkdtemp(join(tmpdir(), "agentrail-browser-"));
const wallet = "0x03a76CD88814C9fcF57d12D7C1c0E2969E613e31";
const block = "59089802";
const sampleTx = "0x5f85cd67127f023c96e2a51cc0abd748ae01dba22045e4ee9d9af994982cd564";
const bounds = new URLSearchParams({ wallet, from: block, to: block });
const reconciliationPath = "/api/v1/b20/reconcile";
const proofPath = "/api/v1/proof-reports/generate";
const results = { source: "loopback-browser-with-live-base", passed: false, devices: [] };
const save = () => writeFile(join(output, "browser.json"), JSON.stringify(results, null, 2) + "\n", { mode: 0o600 });
let browser;
let step = "chromium-launch";

try {
  browser = await chromium.launch();
  for (const [device, view] of [["desktop", devices["Desktop Chrome"]], ["mobile", devices["Pixel 5"]]]) {
    const run = { device, passed: false, pages: [], api: [] };
    results.devices.push(run);
    const page = await browser.newPage({ ...view, serviceWorkers: "block" });
    page.setDefaultTimeout(30_000);
    try {
      const failures = [];
      page.on("pageerror", () => failures.push("page-error"));
      page.on("requestfailed", request => {
        if (new URL(request.url()).origin === origin && request.failure()?.errorText !== "net::ERR_ABORTED") {
          failures.push("same-origin-request-failed");
        }
      });
      await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const navigate = async (path, heading, label) => {
        step = device + "-" + label;
        const response = await page.goto(origin + path);
        assert.equal(response?.status(), 200);
        await page.getByRole("heading", { name: heading, level: 1 }).waitFor();
        run.pages.push(label);
      };
      const clickRequest = async (name, path, status, method) => {
        const [response] = await Promise.all([
          page.waitForResponse(candidate => new URL(candidate.url()).pathname === path && candidate.request().method() === method),
          page.getByRole("button", { name, exact: true }).click(),
        ]);
        run.api.push({ operation: name, status: response.status() });
        assert.equal(response.status(), status);
        assert.equal(response.headers()["payment-required"], undefined);
        assert.equal(response.headers()["payment-response"], undefined);
        return await response.json();
      };

      await navigate("/", "Every agent leaves a trail.", "landing");
      await page.getByRole("link", { name: "Explore verified wallets" }).waitFor();
      await navigate("/trade-proofs/wallets", "Base Wallet Evidence", "wallet-evidence");
      await page.getByLabel("Base address").fill(wallet);
      await page.getByLabel("From block").fill(block);
      await page.getByLabel("To block").fill(block);
      await page.getByRole("button", { name: "Scan address" }).click();
      const evidence = page.getByRole("region", { name: "Address scan results" });
      const knownTrade = evidence.getByRole("link").filter({ hasText: sampleTx });
      await knownTrade.first().waitFor();
      await evidence.getByText("Receipt-confirmed log", { exact: true }).first().waitFor();

      await navigate("/agents/profile?source=live&" + bounds, "Agent Profile", "agent-profile");
      await page.getByText("Insufficient verified history", { exact: true }).waitFor();
      await page.getByRole("region", { name: "Verified trades" }).getByRole("row").filter({ hasText: /BUY.*MSTRc/ }).first().waitFor();
      await navigate("/trade-proofs/wallets/performance?" + bounds, "Wallet Performance", "performance");
      await page.getByText("Provider log completeness is unknown.", { exact: false }).waitFor();
      const performance = page.getByRole("region", { name: "Verified trades" });
      await performance.getByRole("row").filter({ hasText: /BUY.*MSTRc/ }).first().waitFor();

      await navigate("/trade-proofs/reconciliation-api", "B20 Reconciliation API", "reconciliation-tester");
      const reconciled = await clickRequest("Send request", reconciliationPath, 200, "GET");
      assert(reconciled.verifiedTrades.some(trade => trade.transactionHash.toLowerCase() === sampleTx &&
        trade.evidence.receiptConfirmed && trade.settlement.rawQuantity === "264975767"));
      assert.equal(reconciled.coverage.pageEvidenceComplete, true);

      await navigate("/proof-reports/developers", "Proof Report API", "proof-developer-tester");
      await page.getByLabel("Evidence source").selectOption("live");
      await page.getByLabel("From block").fill(block);
      await page.getByLabel("To block").fill(block);
      const generation = await clickRequest("Generate report", proofPath, 201, "POST");
      assert.match(generation.envelope.contentHash, /^[0-9a-f]{64}$/);
      assert.equal(generation.envelope.report.coverage.scope.source, "live");
      assert(generation.envelope.report.verifiedTrades.some(trade => trade.hash.toLowerCase() === sampleTx));
      assert.equal(generation.envelope.report.coverage.providerCompleteness, "unknown");
      assert.equal(generation.envelope.report.coverage.traversalComplete, true);
      const retrieved = await clickRequest("Retrieve report", generation.links.json, 200, "GET");
      assert.deepEqual(retrieved, generation.envelope);
      const verified = await clickRequest("Verify retrieved report", "/api/v1/proof-reports/verify", 200, "POST");
      assert.equal(verified.valid, true);
      assert.equal(verified.chainReplayed, false);
      await navigate(generation.links.page, "Wallet Proof Report", "proof-report");
      await page.getByText("Finalized Base scan", { exact: true }).waitFor();
      await page.screenshot({ path: join(output, device + "-proof.png"), fullPage: true });

      await navigate("/x402", /x402/i, "payment-disabled");
      await page.getByText(/USDC billing is unavailable/i).waitFor();
      for (const [path, options] of [
        [reconciliationPath + "?" + bounds, {}],
        [proofPath, { method: "POST", data: { wallet, source: "live", from: block, to: block } }],
      ]) {
        const response = await page.request.fetch(origin + path, {
          ...options, maxRedirects: 0, headers: { "payment-signature": "phase18-disabled-probe", "content-type": "application/json" },
        });
        assert.equal(response.status(), 503);
        assert.equal((await response.json()).error.code, "payment-disabled");
        assert.equal(response.headers()["payment-required"], undefined);
        assert.equal(response.headers()["payment-response"], undefined);
        run.api.push({ operation: path.split("?")[0] + " disabled payment probe", status: 503 });
      }
      assert.deepEqual(failures, []);
      run.passed = true;
      console.log(device + " browser flow passed");
    } finally { await page.close(); }
  }
  results.passed = true;
} catch {
  results.failure = step;
  console.error("Browser validation failed at " + step + ".");
  process.exitCode = 1;
} finally {
  await browser?.close();
  await save();
}
