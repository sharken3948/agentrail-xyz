# Seven-day B20 wallet report

Use the local analysis worker with any wallet in the audited ERC-8004 cohort. It pins the lower of two finalized heads and finds adjacent agreed block timestamps around the seven-day cutoff. The interval is start-exclusive and target-inclusive. To review a particular historical period, pin its finalized ending block explicitly.

```sh
PYTHONDONTWRITEBYTECODE=1 python3 scripts/run-wallet-analysis.py 0x3e1fe6c4e81b9f59912b0b9074e71dd2f1a61919
PYTHONDONTWRITEBYTECODE=1 python3 scripts/run-wallet-analysis.py 0x3e1fe6c4e81b9f59912b0b9074e71dd2f1a61919 --through-block 63553821 --slices 3
```

Run the same command again to resume an interrupted or sliced report. An existing explicit wallet and endpoint is idempotent. The default local slot pins its first finalized endpoint for retries. For a later report, use a new explicit finalized ending block. The browser profile reads the latest local publication for the wallet. The report worker has no public request or payment endpoint. It writes only beneath `.agentrail/data/wallet-refresh-phase4d/`. Work is bounded by candidate slices, RPC methods, bytes, time, and a shared 147-attempt audit cap. The cap leaves room for documentation lookups under the phase limit. The authoritative 87-wallet checkpoint database is opened read-only.

## Evidence and publication

- Transfer discovery queries only the selected wallet in each direction and filters the 435 catalog contracts. The report records both terminal cursors and deduplicates transaction and log positions. A terminal index can still omit activity, including movements whose net balance effects offset.
- Candidate verification checks independently matching canonical headers and receipts and all wallet/catalog legs in the discovered transaction. A BUY or SELL also requires exact USDC settlement, same-block verified pool evidence, and the wallet's known ERC-8004 binding at the log position. An ordinary direct transfer requires matching ERC-20 calldata and receipt evidence. Other movements remain unresolved.
- ERC-8004 analysis is limited to known IDs. It reconciles registry history and both pinned reads. Scoped history logs use one provider.
- Opening and target inventory are independent of trade verification. Every unavailable amount stays unknown. A target read may establish a holding even where opening state or movements cannot be reconciled.
- FIFO starts with unknown basis for any positive carry-in inventory. For a token with an available opening and target balance, fully traversed candidate movements, and a reconciled inventory, only verified sales that consume fully priced lots contribute realized PnL. Reports state the subset count. No unrealized PnL is published because a trusted price source is unavailable.
- A report can publish before all candidate slices have been processed. It shows progress and the verified trade subset. A finished report can retain unresolved movements or missing balances. Neither status advances the independent fully reconciled refresh checkpoint.

## Audited historical window

Both runs used blocks 60,529,822–63,553,821 and an exact 604,800-second timestamp window. The selected active wallet had 57 indexed transfers across 55 transactions and eight total pages. All 55 receipts matched across providers. Four BUYs and one SELL verified for 50.246195 USDC. The remaining 50 transactions have canonical token movement evidence and unresolved trade/direct classification. The first publication verified one BUY after 30 candidate transactions. A later invocation resumed the stored slices and finished the report. Requesting the same endpoint again used zero HTTP requests.

The original Phase 4C failure at block 60,529,820 came from 20 addresses with no code at that block and code present at the later pinned endpoint. Alchemy and PublicNode agreed on both reads for all 20. The archived aggregate call used the expected catalog and `balanceOf(address)` calldata. Its 20 affected subcalls failed with zero returned bytes. Direct Alchemy calls also returned an execution-reverted error with no balance value. The failure therefore occurred before ABI decoding could yield a balance. Code availability at those two anchors does not identify the exact first deployment blocks.

Both reports had 415 available opening balances and 435 target balances. All 415 tokens with an available opening reconciled under the indexed policy. The active wallet had three positive holdings with unknown acquisition basis. Its verified SELL consumed 24,413,510 raw ANTc units of unknown basis. The quiet wallet's two terminal pages returned no movements and its 435 target balances were zero. No PnL was published for either wallet.

| Measured work | HTTP attempts | RPC methods | Estimated Alchemy CUs | Response bytes | Wall seconds |
|---|---:|---:|---:|---:|---:|
| Opening failure diagnosis | 14 | 108 | 1,380 | 35,181 | 4.14 |
| Active report, initial stage | 67 | 385 | 2,920 | 1,294,799 | 27.69 |
| Active report, resume | 38 | 132 | 1,680 | 811,731 | 9.64 |
| Quiet report | 17 | 40 | 632 | 393,131 | 8.02 |
| Completed duplicate | 0 | 0 | 0 | 0 | 0.20 |

## What a customer could buy

**Seven-day evidence report.** Sell the exact pinned interval, terminal indexed discovery, candidate processing, and a trade and holdings view that explicitly allows unknown balances and PnL. Establish minimum required verification and a retry/refund rule before accepting payment. If either stream fails to reach a terminal page or the worker misses the promised candidate coverage, the checkout terms should say how the customer is made whole. The active sample used 4,600 estimated Alchemy CUs, about $0.002415 at the published $0.525 per million reference rate, excluding provider, hosting, finality, custody, and refund expense. This supports further pricing trials but gives no busy-wallet cost distribution. [Alchemy pricing](https://www.alchemy.com/pricing)

**Fully reconciled incremental refresh.** Keep the existing contract for complete inventory reconciliation and atomic checkpoint publication. Its scope and pricing should follow its own capacity and failure policy. A report with missing opening balances cannot fulfill that contract.

Before enabling USDC payments, run both offers in isolated staging with active and quiet controls, separated report and refresh fulfillment terms, measured provider and worker costs, observed index freshness, and the approved non-value x402/refund rehearsal. Set separate quotas and customer-visible refund conditions. Review the existing [production-readiness checklist](wallet-refresh-readiness.md).
