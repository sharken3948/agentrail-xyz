# Agentrail research notes

Historical research and validation notes from the phases before the copy trading beta. The tools they describe are reachable by URL on agentrail.xyz but are not in the menu, and they are not part of the copy trading flow. Figures are from the dates and block ranges stated and are not kept current.

## Evidence methods and historical validation notes

The surveys and validation phases below document historical Base evidence and the configurations used to review it.

### Base Mainnet identity lookup

Open Agent Registry → Look up a Base identity, or visit `/agents/identity`. Enter a decimal uint256 agent ID. The server checks chain ID 8453 and reads the official ERC-8004 IdentityRegistry at `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`. The owner, registered wallet, and URI are read at the same Base block.

The default RPC is `https://mainnet.base.org`, Base's rate-limited public endpoint. For a dedicated Base Mainnet provider, copy `.env.example` to `.env.local` and set the server-only `BASE_RPC_URL`. Restart the server after changing it. An unreadable registry or provider produces an unavailable result. An ERC-721 nonexistent-token revert produces a missing identity result.

Agent URIs are displayed as registry-provided text. The server does not fetch or render registration documents from arbitrary URLs. Current registry reads and the B20 snapshot’s historical wallet-binding evidence answer separate questions. Neither establishes autonomous AI execution.

[ERC-8004 specification](https://ercs.ethereum.org/ERCS/erc-8004) · [Official deployment list](https://github.com/erc-8004/erc-8004-contracts#base-mainnet) · [Base RPC documentation](https://docs.base.org/base-chain/api-reference/ethereum-json-rpc-api/eth_chainId)

## Onchain B20 evidence

Open Trade Proofs → View onchain B20 evidence, or follow the B20 link on a live ERC-8004 identity. The scan uses the current registered agent wallet and the same server-only Base RPC configuration as identity lookup. It checks inbound and outbound ERC-20 Transfer logs for the ten Coinbase stock contracts in Base's verified asset list. It deduplicates self-transfers and verifies each displayed transfer against the corresponding transaction receipt.

The default range is the most recent 2,000 finalized blocks. Explicit ranges allow up to 5,000 finalized blocks, queried in windows of up to 500 inclusive with up to 12 transfers enriched per results page. Pagination keeps the requested block bounds and checks that the registered wallet has not changed. Provider errors on either log query prevent a coverage result. Missing receipt, timestamp, and historical token reads are shown as unavailable on the affected rows. A provider can silently truncate logs, so this is not an exhaustive history guarantee.

The multiplier and token decimals are queried at the transfer block hash. The derived share equivalent uses floor(raw amount × multiplier / 10¹⁸), then applies token decimals. This is an end-of-block representation, not a claim about the multiplier at an individual transaction index. The scan does not discover failed attempts, unlisted contracts, earlier wallet assignments, internal swap legs, or movements outside the selected range. It does not establish trade direction or AI execution.

Realized PnL requires independently decoded venue swaps and their net settlement flows, complete opening inventories and acquisition lots, fees, quote-to-reporting-currency prices, and corporate-action handling with a defined lot accounting policy. Wallet transfers alone cannot establish a fill price or a realized gain.

[Base verified assets](https://www.base.org/assets) · [Base B20 standard overview](https://www.base.org/blog/b20-tokenized-stocks-on-base) · [Base multiplier ABI](https://github.com/base/base-std/blob/main/changelog/02_Cobalt_B20Asset_multiplier.md)

## Verified B20 trade classification

The Trade Evidence Inspector labels a receipt **Verified BUY** or **Verified SELL** only when the transaction calls an official Aerodrome Slipstream router directly with exactInputSingle or exactOutputSingle, the registered wallet is the transaction sender and recipient, the official historical factory mapping authenticates the pool, and exactly one swap and two ERC-20 transfer logs match the requested side, signed deltas, and wallet settlement. The first adapter supports native USDC. It declines ambiguous paths, partial fills, aggregators, other venues, failed or missing receipts, and unavailable historical proof. Transfer only requires a matching direct ERC-20 transfer or transferFrom call with a single surviving transfer log. Other movements remain Unclassified.

Stock amounts use raw B20 units, with block-end share equivalents shown separately. USDC is displayed in six-decimal units and raw base units. The inspector reports L2 execution gas times effective gas price and the receipt L1 data fee when available. It does not infer an all-in fee, operator fee, or price. ERC-8004 association is read at query time and does not establish historical wallet control or autonomous AI initiation.

### Base venue survey

At finalized Base block 59,087,121, 280 successful factory reads checked the ten verified stock tokens against USDC. The Slipstream survey used enabled spacings on all three officially deployed factories. The Classic survey checked both stable and volatile variants, and Uniswap v3 used fee tiers 100, 500, 3000, and 10000.

| Factory | B20/USDC pool mappings observed | Coverage in this phase |
| --- | --- | --- |
| Slipstream Gauge V3 | 16 across all ten stocks | Direct single-hop proof supported |
| Initial and Gauge Caps Slipstream | None in the sampled pairs and spacings | Adapter verifies a historical factory match if present |
| Aerodrome Classic | Three volatile pools for NVDAc, AAPLc, SPCXc | Unclassified |
| Uniswap v3 | 23 across all ten stocks | Unclassified |
| Nami Algebra | Ten across all ten stocks, independently sampled at block 59,083,275 | Unclassified |

Gauge V3 spacing-10 pools, one per stock:

| Asset | Pool |
| --- | --- |
| NVDAc | `0x853F5f1B92b16714Fe6CDA67CAad0856B83C7ab9` |
| METAc | `0xEAF57753BC382E0324a1D43F72E7027705a2273E` |
| AAPLc | `0xA3b1E3f9747065e2073722Ff4c9027d3eA4994F0` |
| GOOGLc | `0xB1987CAD1682841b4b641d50E520777eC5Ab5542` |
| AMZNc | `0xd03Bc8C7F2FAedCe2aac81bF0444AEA08Ea06E9b` |
| MSFTc | `0x7103eB3c9590d1281f7dc03b2A9EE27C39dF5D54` |
| MSTRc | `0x8b27f626ab668197000BC722A1012022CAeD10E2` |
| SNDKc | `0x5A8236f575471e7BfCA2C8462a200c28f737246E` |
| SPCXc | `0x0bf58fe0FAc935Ac69595c19B12Ba0d75E3F8c0E` |
| TSLAc | `0x469337fDcc5E8f38e2E4B670B04F57865D13a7BB` |

Factory registration establishes pool existence at the sampled block. It gives no assurance about liquidity or trading activity. The runtime authenticates each candidate against historical state instead of relying on this snapshot.

[Base verified assets](https://www.base.org/assets) · [Slipstream deployments and interfaces](https://github.com/aerodrome-finance/slipstream) · [Aerodrome Classic deployments](https://github.com/aerodrome-finance/contracts#deployment) · [Uniswap v3 Base deployments](https://docs.uniswap.org/contracts/v3/reference/deployments/base-deployments) · [Circle USDC contract addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses) · [Nami Base deployments](https://docs.nami.fi/reference/contracts)

### Live pool execution examples

The official Slipstream Gauge V3 factory returned the MSTRc/USDC pool for Base transaction [0xe52a4a19…9f9e](https://basescan.org/tx/0xe52a4a197b308f430e25e2596a950150987c091a927c4ce250a468d5675b9f9e#eventlog) at block 59,088,994. The successful receipt's swap at log 48 matched a pool output of 22,573,785 MSTRc base units at log 46 and pool input of 21,714,904 USDC base units at log 47. The counterparty was an intermediary distinct from the transaction sender, so the pool execution does not establish a verified wallet BUY or SELL.

In Base transaction [0xda1b4d7f…ca6c](https://basescan.org/tx/0xda1b4d7f9f0aa19919d367cc35f7ea034e0d6174a1f30bb12c9cfeb3662dca6c#eventlog), Nami's historical factory mapping authenticated the MSTRc/USDC pool. The successful receipt matched swap log 17 with MSTRc input of 44,761,192 base units at log 15 and USDC output of 43,213,554 base units at log 14. Multiple swaps and intermediary settlement leave the wallet-level direction unclassified.

### Historical indexing strategy

- **Direct RPC scanning** keeps verification close to the source and needs no storage. Each page repeats log and historic-state requests. Rate limits, archive retention, and provider truncation make deep history difficult to audit.
- **A dedicated indexer** can backfill finalized blocks with adaptive ranges, persist per-chain checkpoints and coverage gaps, version pool/event decoders, and link transactions, receipts, and settlement logs by block hash, transaction hash, and log index. It requires operation, storage, archive RPC access, and reorg and replay handling.
- **External indexed data** can accelerate discovery and cross-check gaps. Retention, venue coverage, decoder changes, rate limits, and vendor dependence vary. Use returned hashes as candidates and independently validate them from receipts and historical factory state.

The shipped MVP reads the existing wallet snapshot and checkpoints. The historical tools retain finalized bounds, content hashes, and coverage records for replay. The web app does not launch discovery or backfills.

[Base JSON-RPC log queries](https://docs.base.org/base-chain/api-reference/ethereum-json-rpc-api/eth_getLogs) · [The Graph event indexing and historical retention](https://thegraph.com/docs/en/subgraphs/developing/creating/subgraph-manifest/)

## Base agent discovery

Open Agent Registry → Discover Base agents. The shipped read-only snapshots contain real Base Mainnet records. Registration and reserved `agentWallet` metadata events identify candidates. ERC-721 ownership and `getAgentWallet` are read at the finalized end block. The scanner matches addresses against Transfer logs from all ten Base-verified stock contracts and uses the existing receipt classifier for eligible matches. An identity with an unset wallet is shown as ineligible for matching. The cohort is event-derived and has no ranking. Snapshot end-block associations do not establish historical control or autonomous execution.

| Finalized block range | Identities examined | IDs with registered wallet | Distinct wallets in range | Matching wallets | Market B20 transfer logs |
| --- | ---: | ---: | ---: | ---: | ---: |
| 59,104,065–59,114,064 | 39 | 2 | 1 | 0 | 13,369 |
| 59,080,000–59,089,999 | 104 | 7 | 5 | 0 | 5,662 |

Both ranges returned all requested registration, wallet-event, and stock-transfer queries. A second RPC returned exactly the same transfer log keys in the final 100 blocks of each range (122 and 57 logs). Those spot checks do not certify the rest of either range. They are noncontiguous samples. The 143 distinct identities include 134 with an unset registered wallet. Nine identities shared five distinct registered wallets across the two snapshots. There were zero wallet matches and zero verified BUY/SELL transactions. In an additional ownership-only cross-check at block 59,114,064, all 524 nonzero B20 participant addresses returned zero registry NFT balance. That cross-check cannot exclude a wallet associated with an NFT owned by another address.

### Reproduce or extend the bounded scan

```sh
npm run discover
DISCOVERY_RUN=earlier npm run discover -- 59080000 59089999
```

The command accepts inclusive start and end blocks and an optional window size. It uses `BASE_RPC_URL` from the shell or `.env.local`. The public Base RPC is rate-limited. The two checked-in snapshots were collected using a temporary public Base RPC override without changing the project configuration. Each run accepts up to 15,000 blocks, defaults to 10,000, caps windows at 500 blocks and identity examination at 1,000, and attempts receipt classification for up to 48 previously unresolved wallet transactions per run. Use a smaller window with a new named run if your provider requires it.

Each successful query is checkpointed under `.agentrail/discovery.json` or `.agentrail/<name>/discovery.json`. The same command resumes unfinished work and verifies the pinned block hash. It slows down after errors and pauses log queries after four consecutive failures. Failed requests and unresolved wallet reads stay visible. The completed `discovery-snapshot.json` is separate from the raw checkpoint. The interface reads the reviewed snapshots packaged in `data/base-discovery.json`. To refresh the page dataset, review a completed snapshot and include it in that array.

### Observed routes and attribution limits

The newer range returned 9,906 distinct market transaction hashes with B20 Transfer logs. Historical factory reads confirmed B20/USDC pool mappings for Slipstream Gauge V3, Aerodrome Classic, Uniswap v3, and Nami Algebra. Joining the sampled factory pools to returned stock logs found 2,699 Slipstream pool-touching logs, 256 for Uniswap v3, 211 for Nami, and zero for the three Aerodrome Classic volatile pools. These are transfer counts. The receipt samples below establish pool-level activity for the three active venues.

- **Slipstream:** SPCXc swap log 192 at block 59,114,046 settled through a contract that was distinct from the transaction sender. An AAPLc receipt also touched the official Uniswap v4 PoolManager at a different address from the Slipstream pool. [SPCXc receipt](https://basescan.org/tx/0x61a646251a33162eff8086def498eba2fb288b59783b5cb582cf051c31bf6893#eventlog) · [AAPLc receipt](https://basescan.org/tx/0x5957d686e9df4dafe2d1e1df7aaed04e242d209edf2a4cfe9c7a0ceb239ee492#eventlog) · [Uniswap deployment](https://developers.uniswap.org/docs/protocols/v4/deployments)
- **Uniswap v3:** SNDKc swap log 89 shared a receipt with a second swap and went through an intermediary. [SNDKc receipt](https://basescan.org/tx/0xfedce741331b067fba325dca53cd8e7cceff5ba731564d4f45c8b92167d3f839#eventlog) · [Uniswap v3 Base deployment](https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments)
- **Nami Algebra:** A METAc swap was included in a transaction targeting an ERC-4337 EntryPoint. The earlier MSTRc example also used multiple pools and intermediary settlement. [METAc receipt](https://basescan.org/tx/0x94970b6ac62d716cd92c849079a81840b4334262ec8ecc4fbe6bbd0804c25323#eventlog) · [Nami deployment](https://docs.nami.fi/reference/contracts)
- **Aerodrome Classic:** Factory mappings exist for three tested B20/USDC pools. The sampled range returned zero matching transfer logs involving those pools. [Aerodrome deployment](https://github.com/aerodrome-finance/contracts#deployment)

The receipts support pool-level execution. They do not link these trades to the discovered cohort. A dependable routed-trade adapter needs independently matched wallet and settlement flows, route boundaries, decoder-specific event semantics, and user-operation attribution for batched smart-account transactions. No BUY/SELL validation rules were widened.

### Next indexing phase

Revisit the finalized registry history in resumable partitions and build wallet association intervals from registrations, metadata updates, and ownership transfers, validated with historical reads. Join those intervals to a separate stock-transfer index by block and address. Cache a single receipt per candidate hash for replayable venue and wallet settlement decoding. The 19,031 transfer logs across 20,000 sampled blocks support filtering at the log layer before fetching receipts, especially in the newer window with 9,906 distinct hashes. Record raw logs, block hashes, source range completion, and versioned classification outcomes in local append-only partitions with a SQLite query index. Compare sample partitions against a second provider to check completeness. Keep a durable database or hosted service out of this phase.

[ERC-8004 wallet metadata](https://ercs.ethereum.org/ERCS/erc-8004) · [Official Base registry deployment](https://github.com/erc-8004/erc-8004-contracts#base-mainnet) · [Base verified stock contracts](https://www.base.org/assets)

## Evidence-first wallet discovery

Open Trade Proofs → Explore B20 wallets or use `/trade-proofs/wallets`. Any valid nonzero Base address can be inspected without an ERC-8004 identity. The wallet and registered-agent views share the bounded scan and receipt inspector. Reported directions still require the independently matched direct Slipstream fill from Phase 4. The wallet page has no signing or identity claim operation.

Discovery reuses the two finalized, checkpointed Phase 5 transfer partitions and rechecks both end-block hashes through Base RPC. The partitions cover 59,080,000–59,089,999 and 59,104,065–59,114,064. Both returned all 10,000 requested blocks. The gap between ranges is outside coverage, and provider truncation remains possible. The snapshot counts distinct transaction hashes and nonzero transfer endpoints. A repeat participant has at least three distinct hashes spanning both periods.

Role evidence is separate from activity. An ordinary-wallet candidate has a sampled top-level send and no runtime code at the snapshot block. EIP-7702 designation bytecode identifies delegated EOAs. A successful UserOperationEvent from a known EntryPoint identifies an ERC-4337 account. Official deployment records identify routers and the Uniswap v4 PoolManager. Historical factory mappings identify the surveyed B20/USDC pools. Other code-bearing, no-code, or unreviewed addresses retain unresolved roles. The role review probes up to 100 repeat addresses plus a limited set of known deployments and receipt proofs. A no-code snapshot or repeated transactions cannot establish the controller's identity.

The 20,000 returned blocks contain 659 nonzero participant addresses, 227 repeat participants, and 14,187 distinct transaction hashes. The reviewed dataset identifies eight ordinary-wallet candidates, four delegated EOAs, and one ERC-4337 account. Twelve of those candidates appeared in both periods and met the repeat threshold. The ERC-4337 account appeared only in the later period. The recorded smart-account evidence is a successful operation event. It supplies a role, while route and settlement proof remain separate.

```sh
npm run discover:wallets
npm run audit:wallets
```

Those commands read the existing `.agentrail/discovery.json` and `.agentrail/earlier/discovery.json` partitions. The address review checkpoints role reads in `.agentrail/wallet-addresses.json`. The receipt review checkpoints address/hash pairs in `.agentrail/wallet-receipts.json`, stops on a reported rate limit, and caps a run at 24 candidate pairs. Completed files under `.agentrail/wallet-snapshot.json` and `.agentrail/wallet-audit-snapshot.json` are reviewed before copying into `data/` for the browser. The shipped research used a temporary public Base RPC override. The commands otherwise use the configured `BASE_RPC_URL`.

The reserved `WalletAgentClaim` type describes a future authorization to link a registry identity. Public discovery creates no such record. Phase 11 records self-described profiles authorized by the wallet and reads ERC-8004 associations independently. Authority to change the registry identity and autonomous execution remain separate questions.

[Base verified stocks](https://www.base.org/assets) · [EIP-7702](https://eips.ethereum.org/EIPS/eip-7702) · [ERC-4337 deployments](https://github.com/eth-infinitism/account-abstraction) · [LI.FI Base deployment](https://github.com/lifinance/contracts/blob/main/deployments/base.json)

### Receipt audit

The selected sample contained 24 wallet/hash pairs and 24 distinct transaction hashes. All 24 had a receipt-confirmed B20 log. One was **Transfer only**, 23 were **Unclassified**, and zero met the wallet-level **Verified BUY/SELL** rule. The 24 pairs are a bounded sample of reviewed wallet participants. No classification rate is claimed for the remaining market or wallet history.

- A standalone SNDKc transfer matched the sole receipt transfer log and direct token calldata at block 59,113,442. [Transfer-only receipt](https://basescan.org/tx/0x89d3939cf770aa051a50d8fcea08dacb7d68f8f07e86aa0e9ca414776d900366#eventlog)
- A repeat ordinary-wallet candidate had a receipt-confirmed SNDKc transfer and a swap event at block 59,114,018. Its top-level target was outside the supported direct Slipstream router path. [Routed receipt](https://basescan.org/tx/0xb78ac735aeb5dfc2e1887a2c66e5c3500fe7ebc8be38f673d974987424a36d64#eventlog)
- A successful ERC-4337 operation names the observed account in a receipt containing its MSTRc transfer at block 59,113,352. That observation remains unclassified as a trade. [Smart-account receipt](https://basescan.org/tx/0xbf1b637c6f68df45c3d772f3076dd7d471714027c9502a52c8bad70b4368f380#eventlog)

### Product validation

| Product | Documented overlap | Where Agentrail needs to earn its place |
| --- | --- | --- |
| Etherscan / BaseScan | Address-level ERC-20 history with contract and block filters | Explain the relationship between B20 movement, pool execution, and settlement with exact receipt evidence and scan coverage. |
| BStocks | B20-native portfolio with multiplier-aware holdings, allocation, drift, and value history | Serve address-based verification and reconciliation across wallets and venues, including historical block-end quantities and unresolved evidence. |
| Dune | Curated DEX and aggregator datasets that can be queried for wallet activity | Provide a workflow with source-linked classification, explicit unclassified reasons, reproducible coverage partitions, and evidence exports. |
| Nansen | Wallet transactions, counterparties, trade and PnL tools across supported networks | Focus on independently replayable B20 settlement evidence and contract-role provenance. Public documentation alone does not establish exact ten-asset, venue, or historical coverage for these competitors. |

Generic wallet history already has strong substitutes. Prioritize a wallet-first evidence workflow for teams reconciling Base stock activity, with optional ERC-8004 association later. The current sample validates a supply of observable wallet evidence and also reveals a major trade-coverage gap. Before asking users to pay, resolve one high-volume routed settlement pattern using real receipts, publish exact supported coverage and unresolved cases, and test whether repeat users will pay for reproducible CSV/JSON evidence packets, discrepancy alerts, or recurring audit exports. Treat that as a paid-pilot hypothesis. Identity and reputation should follow verifiable ownership claims and enough attributed evidence to support meaningful conclusions.

[Etherscan transfer API](https://docs.etherscan.io/api-reference/endpoint/tokentx) · [BStocks portfolio](https://basestocks.finance/portfolio) · [Dune curated DEX trades](https://docs.dune.com/data-catalog/curated/dex-trades/evm/dex-trades) · [Nansen API capabilities](https://docs.nansen.ai/api/overview)

## Routed B20 reconciliation

Phase 7 reopened each of the 23 unclassified receipts from the Phase 6 wallet audit, inspected its transaction envelope and logs, checked sampled pool factories against historical state, and replayed the same 24 address/hash/block tuples using the production scanner. The original audit is preserved. `data/routed-wallet-audit.json` records each transaction's routing pattern, visible wallet flows, pool swap logs, operation evidence when present, and before/after classification.

| Pattern in the original unclassified set | Count | Outcome |
| --- | ---: | --- |
| Dromos verified SwapRouter with exactInputSingle calldata | 5 | Verified wallet fills |
| Single Dromos pool via an intermediary with direct wallet settlement | 4 | Verified wallet fills |
| Multiple swaps across Dromos, Aerodrome, Uniswap v3 or v4 | 4 | Unclassified |
| Dromos position manager mint or decrease/collect | 4 | Unclassified |
| Relayer to an EIP-7702-delegated wallet | 2 | Unclassified |
| ERC-4337 operation with stock movement and no swap | 2 | Unclassified |
| Alternate settlement and additional wallet flows | 1 | Unclassified |
| Aggregator with a distinct payer and no matching wallet USDC leg | 1 | Unclassified |

The replay moved from 0 verified trades, 1 transfer-only and 23 unclassified to 4 verified BUY, 5 verified SELL, 1 transfer-only and 14 unclassified. All 24 had matching stock transfer logs and successful receipts. The audit proves outcomes for the sample only.

The new adapter supports an isolated concentrated-liquidity Slipstream swap, with a pool authenticated by its allowlisted factory at the transaction block hash. The B20 and native USDC transfer logs must move in opposite directions directly between one wallet and one pool, match both signed pool deltas, and identify the observed stock log. For an intermediary transaction, the wallet must be the top-level sender and the top-level target must be the pool's swap caller. Independently, an ERC-4337 route can use a single successful UserOperation from a supported EntryPoint whose sender is the wallet, with both transfers and the swap between BeforeExecution and the UserOperationEvent. Extra token flows, other swap or position events, mismatched amounts, unknown historical pools, and missing RPC evidence fail closed. Existing exact-input/exact-output checks remain in force for known routers.

The positive ERC-4337 swap path is tested with deterministic logs. This live sample had no isolated matching ERC-4337 swap. The two EntryPoint receipts were stock transfers, and one operation named a different account than the observed recipient. L2 execution and L1 data fees remain transaction-level components. UserOperation gas cost and paymaster are separate evidence when available. External rebates, internal native flows, and autonomous AI execution cannot be established from these receipt proofs.

Run `npm run audit:wallets -- --replay` with the original wallet scan checkpoints and a Base RPC provider. It reads the frozen 24-sample baseline and writes a separate resumable routed checkpoint and output under `.agentrail/`. The browser reports the reviewed routed replay. Existing discovery coverage and scan windows are unchanged.

A scoped read-only reconciliation API pilot is justified for these routes. Commercial rollout needs a larger out-of-sample benchmark across common aggregators and account implementations, a machine-readable coverage contract, explicit exclusions, and prospective customer validation. Prioritize decoding split and relayed settlement only where wallet debits, credits and route boundaries can be independently recovered. No fees are charged in this phase.

[Dromos factory verified code](https://basescan.org/address/0x9CB220581b91b0C83223012FE69688b92aD07a76#code) · [Dromos router verified code](https://basescan.org/address/0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418#code) · [Dromos position manager](https://basescan.org/address/0x4857DB576eE0e45F10525eC59527BfD10beeC60b#code) · [ERC-4337 account abstraction deployments](https://github.com/eth-infinitism/account-abstraction)

## B20 Reconciliation API pilot

On the hosted beta at agentrail.xyz this endpoint is turned off and returns 503; it runs in local mode. `GET /api/v1/b20/reconcile` exposes finalized Base wallet reconciliation using the same Phase 7 engine as Base Wallet Evidence. Open `/trade-proofs/reconciliation-api` in the local app to run a sample and inspect its JSON response. The [API reference](b20-reconciliation-api.md) includes pagination, real transaction examples, coverage semantics, and rate limits.

## Verified wallet performance

Open `/trade-proofs/wallets/performance` from Base Wallet Evidence to analyze a finalized wallet range or inspect a reviewed audit sample. [Metric definitions and evidence limits](wallet-performance.md) describe verified settlement, derived activity, and the inputs still needed for realized PnL.

## Agent profiles and wallet verification

Open `/agents/profile` to inspect any Base wallet, check optional ERC-8004 registry evidence, or publish a self-described profile claim with a one-time wallet signature. [Agent Profile evidence and local signing protocol](agent-profile.md) explains each indicator and the remaining live validation requirements.

## Wallet Proof Reports

Open `/proof-reports` to create a content-addressed evidence snapshot. Reports include a share URL and portable JSON with an offline verifier. [Proof Report format, API, and storage review](proof-reports.md)

### Phase 13: Proof Report API and commercial pilot

Open `/proof-reports/developers` to generate, retrieve, and verify a report from the browser. Agents can import the [OpenAPI contract](../public/openapi/proof-reports-v1.json).

### Phase 14: Production foundations

This phase added the shared storage adapter, generation idempotency, pilot ingress and privacy-safe metrics. Local development continues to use the existing files and in-memory coordination.

### Phase 15: Base USDC x402

See the [x402 integration guide](x402-payments.md) for HTTP requirements, mock usage, settlement handling, and live-pilot prerequisites. Hosted deployment configuration requires real payments off. Local mock mode is available for offline tests.

### Phase 16: Pre-release security and validation

This phase reviewed security findings and release gates. Keep payment gating off for validation.

### Phase 17: x402 interoperability and settlement recovery

See the [standard client flow and offline SDK test](x402-payments.md) and the [operator recovery procedure](x402-recovery.md). Payment gating remains off by default.

### Phase 18: Live validation and operational readiness

Run `npm run validate:live` locally and enter two independent Base archive RPC URLs at the hidden prompts. See the [per-quote recipient custody assessment](recipient-custody.md).
