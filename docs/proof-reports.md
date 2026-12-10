# Agentrail Proof Reports v1

Open **Base Wallet Evidence → Proof reports**, or create a report from a wallet performance page or Agent Profile. A report is a frozen Base Mainnet snapshot. Its address, evidence scope, optional identity, indicators, limitations, and generation time are included in the content hash. Opening the share URL loads stored evidence without refreshing the chain or the current identity record.

The reviewed sample for wallet `0x03a76CD88814C9fcF57d12D7C1c0E2969E613e31` records an [MSTRc BUY](https://basescan.org/tx/0x5f85cd67127f023c96e2a51cc0abd748ae01dba22045e4ee9d9af994982cd564#eventlog) settling **264.975767 USDC** and an [SNDKc SELL](https://basescan.org/tx/0xb78ac735aeb5dfc2e1887a2c66e5c3500fe7ebc8be38f673d974987424a36d64#eventlog) settling **61.77118 USDC**. Its verified turnover is **326.746947 USDC** across two sampled transactions. There is no continuous block coverage or archived block timestamp in this source.

## Generate, consume, and inspect

For integrations that require explicit live block bounds, use the [Phase 13 agent API and examples](proof-api-pilot.md).

```bash
curl --silent --show-error http://localhost:3000/api/v1/proof-reports \
  --header 'Content-Type: application/json' \
  --data '{"wallet":"0x03a76CD88814C9fcF57d12D7C1c0E2969E613e31","source":"audit"}'
```

- Supply `wallet` and `source` (`audit` or `live`). For live scans, `from` and `to` are optional inclusive decimal block strings. Provide both or omit both to scan the latest 2,000 finalized blocks. An optional decimal string `agentId` attaches a fresh registry read. Optional boolean `includeIdentity` includes the origin-scoped wallet control record and public self-description if available. Default generation omits both. The report is readable by anyone who can reach its URL and knows the hash.
- HTTP 201 returns `{ envelope, links: { page, json } }`. The page is `/proof-reports/<sha256>` and the JSON export is `GET /api/v1/proof-reports/<sha256>`. The export is the exact envelope, `{ contentHash, report }`. Generation can return 400 for invalid input, 404 for a missing audit sample, 422 for an invalid finalized range, 429 for a busy process, 503 for upstream or storage failure, and 507 when the local store is full.
- `report.schema` is `agentrail.proof-report`, `version` is 1, and `chainId` is 8453. Pair each `verifiedTrades` reference with its `observations` record by transaction hash and B20 log index. Inspect the receipt at the transaction hash and block hash when available. Compare the recorded B20 and USDC legs and swap log, then check the pool and factory registration at the transaction block. Re-run chain verification through an independent archival Base provider for a separate evidence check.
- Distinguish `coverage.scope.source` and `snapshot.generatedAt` before interpreting totals. Live scope lists the exact requested range, finalized head at first scan, inclusive windows, matching and analyzed logs, discarded entries, and stop reason. The generation time states when the document was produced. The latest observed block and any available block timestamp describe the included observations. Unknown values are null. Audit scope describes a reviewed sample and has no continuous scan coverage.
- Amounts and block heights use decimal strings. Native USDC uses six decimals and fees are transaction-level wei. Indicators describe verified turnover, active periods, incomplete and unclassified activity, and the history requirement for realized PnL. Wallet control is a local historical attestation, claims are self-described, and autonomous AI execution remains unverified.

## Independent integrity verification

```bash
node --import tsx scripts/verify-proof-report.ts downloaded.json EXPECTED_SHA256
```

The verifier works offline. It validates the schema, required settlement and log references, coherent coverage, and re-derives verified, unclassified, and performance summaries from included observations. Retain the hash from the share URL or an independently trusted channel and pass it as the second argument. Exit 0 indicates the snapshot matches its digest and satisfies the v1 consistency checks.

To reproduce the digest elsewhere, serialize only `report` to compact JSON. Recursively sort object keys by UTF-16 code-unit order, retain array order, use ECMAScript JSON escaping and finite number formatting, and hash the exact UTF-8 bytes with SHA-256. Encode the digest as 64 lowercase hexadecimal characters. The included TypeScript verifier implements this serialization. The generation time participates in the digest, so a new capture can produce a new URL even when observations are unchanged.

A matching digest binds bytes to a known snapshot. Anyone can hash replacement content. The digest carries no issuer signature or RPC attestation. Completeness requires independent replay and may remain unknown even when two providers agree. Phase 11 stores only the timestamp, method, optional Base block, and signed-claim fields. Ownership signature bytes are ephemeral, so the snapshot records the local verifier's result and cannot reproduce that original signature check. ERC-8004 association is a separate on-chain observation.

## Local and hosted limits

Hosted report storage and admission use Supabase PostgreSQL. Generation defaults to disabled in the hosted beta. See the [database setup guide](database.md).

Generation allows two concurrent jobs and 20 admitted requests per minute per process. Request bodies are capped at 2 KiB. The live scanner reuses the Phase 10 bounds of 2,000 blocks, four pages, up to 48 observations, and a 15-second scan deadline. The local report store keeps up to 512 verified snapshots under ignored `.agentrail/proof-reports/`, capped at 128 KiB each. URLs resolve on the Agentrail instance that has the stored files. Use the JSON export for portability. Local capacity and limiter state assume one Node process and a trusted writable filesystem.

Phase 11 keeps one-time signing challenges and rate counters in memory. Claims are written by temporary file and atomic rename under `.agentrail/agent-profiles/`. The per-wallet write guard protects one handler process. A shared mounted directory alone cannot coordinate challenge redemption, stale writes, or rate limits across instances. Before serving multiple instances, move challenge issuance and atomic consume to a shared TTL store, use durable per-origin and per-wallet claim revisions with compare-and-set transactions, enforce shared quotas, define revocation and retention, and record consent and signing provenance if third parties need independently verifiable ownership attestations. Protect both stores with least-privilege access and establish backups and integrity checks. Shared report storage must support create-if-absent by digest and host-independent reads.

The versioned generator, verifier, storage interface, and generation route are separate. A future x402 admission check can run before scan or storage work, with idempotency to avoid duplicate charging and an explicit policy for when exports remain public. This phase runs locally without payment or infrastructure changes. Live Base and desktop/mobile browser validation remain pre-release requirements.
