import { open } from "node:fs/promises";
import { maxReportBytes, verifyProofReport } from "../lib/proof-reports/report";

async function main() {
  const [file, hash, ...rest] = process.argv.slice(2);
  if (!file || rest.length) throw new Error("Usage: verify-proof-report <file.json> [expected-sha256]");
  const input = await open(file, "r");
  try {
    const contents = Buffer.alloc(maxReportBytes + 1);
    let used = 0;
    while (used < contents.length) {
      const { bytesRead } = await input.read(contents, used, contents.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used > maxReportBytes) throw new Error("Report exceeds byte limit.");
    const verification = verifyProofReport(JSON.parse(contents.toString("utf8", 0, used)), hash);
    if (!verification.ok) throw new Error(verification.reason);
    console.log(verification.envelope.contentHash, verification.envelope.report.wallet);
  } finally {
    await input.close();
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : "Could not verify report."); process.exitCode = 1; });
