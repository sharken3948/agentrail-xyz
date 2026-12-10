# Verified wallet performance

Open **Trade Proofs → Base Wallet Evidence → Wallet performance**. Any nonzero Base address can be analyzed without an ERC-8004 claim. The report scans finalized Base Mainnet using the same B20 receipt classifier as Wallet Evidence and the reconciliation API. A wallet lookup accepts up to 2,000 blocks and defaults to the most recent 2,000 finalized blocks.

## Scope and provenance

- **Finalized Base evidence** is queried through the server's configured RPC provider. A report processes up to four scanner pages and 48 observations within 15 seconds. It can finish with partial coverage after a page limit, timeout, provider error, or pagination mismatch. Coverage reports the number of fully traversed blocks, discarded logs and receipt-confirmed transactions. A completed traversal covers the provider's returned observations. Independent log completeness is unknown.
- **Reviewed audit samples** are real historical Base transactions documented in the Phase 7 audit. This mode does no RPC work and contains only the selected transactions. It does not establish range coverage, timestamps or fees. For example, wallet `0x03a76CD88814C9fcF57d12D7C1c0E2969E613e31` has one verified MSTRc BUY and one verified SNDKc SELL in the reviewed sample, with **326.746947 USDC** in gross settlement.

## Metric definitions

| Metric | Evidence and calculation |
| --- | --- |
| BUY and SELL counts | Distinct transaction hashes with a successful receipt match and one isolated B20 fill classified by the existing engine. Conflicting observations or incomplete settlement leave the transaction unclassified. |
| Gross USDC volume | Exact integer sum of the settlement legs from verified BUYs and SELLs. This is a turnover measure. |
| Observed asset exposure | Share of gross verified USDC volume attributable to each B20 asset. The breakdown shows paid and received settlement separately. Shares are truncated to two decimal places and can sum below 100%. Inventory and current exposure need separate evidence. |
| Trading frequency and periods | Distinct trade-active blocks, first and last observed trade blocks and trades per active block. UTC days are shown for trades with matched block timestamps. The observed rate per 1,000 blocks requires a fully traversed range without discarded logs or conflicting transactions. That rate still depends on provider log coverage. |
| Transaction costs | L2 execution and L1 data fees summed separately from receipt-backed fields on verified transactions, with a denominator for each component. Fees are native ETH, at the transaction level, and may include other parties in a bundle. A missing field remains unavailable. |
| Unclassified ratio | Distinct unclassified transaction hashes divided by all distinct observed B20 transaction hashes, including standalone transfers. An empty observation set leaves the ratio unavailable. |
| Realized PnL | **Insufficient verified history**. Current inputs provide neither complete acquisition lots and opening inventory nor a continuous multiplier and fee history. Converting fees to USDC and allocating bundled costs would also require independent evidence. |
| Win rate, ROI, unrealized PnL and drawdown | Unavailable from the current evidence. They require reconciled positions and defensible cost, pricing and time-series methods. |

The reusable engine in `lib/performance/analytics.ts` consumes wallet-scoped evidence and explicit coverage metadata. Live scanner and historical audit adapters feed the same engine. Each verified result retains the transaction hash and receipt log indices for independent inspection. The report has no dependency on identity, reputation or payments.
