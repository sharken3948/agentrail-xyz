# B20 Reconciliation API v1

Phase 15 adds optional [x402 payment gating](x402-payments.md). It is off by default.

**GET `/api/v1/b20/reconcile`** reconciles B20 transfer observations for a wallet on finalized Base Mainnet (chain ID 8453). Start Agentrail locally with `npm run dev` and open `/trade-proofs/reconciliation-api` to send requests in the browser. The API accepts public address queries without authentication or signing. Browser GET requests can be sent across origins.

| Parameter | Required | Accepted values |
| --- | --- | --- |
| `wallet` | Yes | A nonzero 20-byte Base address, lowercase or valid EIP-55 checksum. |
| `from`, `to` | Yes | Inclusive decimal block numbers with no leading zeroes. Use 1–5,000 blocks and an upper bound at or below the finalized Base head. |
| `asset` | No | Case-insensitive B20 symbol or contract address from the [asset allowlist](../lib/b20/assets.ts). Omit it to query all ten. |
| `end`, `offset` | Continuations | Copy both fields from `pagination.next`. Keep the original wallet, range, and asset. |
| `windowFingerprint` | Recommended when returned | Copy from `pagination.next` when continuing in the same window. It checks that the provider's observed log set is unchanged. |

Observations are ordered newest-first by block and descending log index within each response array. Each request scans at most 500 blocks and enriches at most 12 observations. Follow `pagination.next` until it is null, including after an empty page. Copy every field in the continuation. A fingerprint mismatch returns HTTP 409 so clients can restart the original query before reusing an offset. Older-window cursors use offset zero and omit the fingerprint. Clients using only `end` and `offset` retain legacy pagination behavior and may skip or repeat rows if the provider changes its response. A stable fingerprint confirms repeatability for returned logs in one window. A provider can consistently omit logs. Deduplicate observations by `blockHash` and `evidence.transferLogIndex`. One transaction may produce multiple observations, including across pages.

## Request examples

```bash
curl --get 'http://localhost:3000/api/v1/b20/reconcile' \
  --data-urlencode 'wallet=0x03a76CD88814C9fcF57d12D7C1c0E2969E613e31' \
  --data 'from=59089802' --data 'to=59089802' --data 'asset=MSTRc'
```

For a window with more than 12 observations, a continuation can contain `end=59089802`, `offset=12`, and a 64-character `windowFingerprint`. Append all three values to the original request.

## Response

| Field | Meaning |
| --- | --- |
| `version`, `network`, `query` | Contract version, finalized Base head observed for this request, and normalized input. |
| `verifiedTrades` | `BUY` or `SELL` for an isolated fill with matching wallet settlement and canonical historical pool evidence. |
| `transferOnly` | `TRANSFER_ONLY` for a confirmed standalone ERC-20 transfer. |
| `unclassified` | `UNCLASSIFIED` for observations outside the proof model or with missing or inconsistent proof. Read each row's `reason`. |
| `asset`, `settlement` | Nonnegative raw integer strings. `blockEndScaling` provides the multiplier and derived shares when available. Native USDC settlement on verified rows includes its exact decimal string and six-decimal precision. Other rows have null settlement. |
| `evidence` | Receipt status and confirmation, transaction and block links, log indices, and, for a verified row, pool/factory, route attribution, and signed pool deltas. `blockHash` pins the historical state that the proof uses. For ERC-4337, `route.attribution.gasCost` is the operation cost in wei when present. |
| `coverage` | Selected assets, scanned block window, unique matched logs, discarded provider entries and page evidence gaps. `pageEvidenceComplete` covers only the page's enriched observations and discarded logs. `providerLogCompleteness` is always `unknown`. |
| `warnings` | Stable codes for coverage limits, provider completeness, remaining pages and incomplete evidence. Common gaps include unavailable receipts, transaction envelopes, block headers, historical pool state or block-end scaling. |

Block numbers and timestamps are decimal strings, with timestamps in Unix seconds or null. The scanner can verify a raw settlement when the separate share-scaling lookup or timestamp is unavailable. It needs the successful receipt, the matching observation, and the required trade proof to verify a fill.

To reproduce a proof, fetch the transaction envelope and receipt by `transactionHash`. Match their block hash and inspect the receipt logs at the reported transfer, settlement, and swap indices. Check that the two wallet settlement legs match the signed pool deltas and that the allowlisted factory's `getPool` call returns the swap emitter for the pair and tick spacing. Use an `eth_call` pinned to `blockHash` with `requireCanonical: true`. For ERC-4337 attribution, also inspect the operation log boundaries in `evidence.trade.route`.

This excerpt shows a real Base BUY from the Phase 7 evidence capture. Unrelated response fields are omitted.

```json
{
  "verifiedTrades": [
    {
      "classification": "BUY",
      "transactionHash": "0x5f85cd67127f023c96e2a51cc0abd748ae01dba22045e4ee9d9af994982cd564",
      "blockNumber": "59089802",
      "asset": { "symbol": "MSTRc", "rawQuantity": "275687753" },
      "settlement": { "symbol": "USDC", "rawQuantity": "264975767", "quantity": "264.975767" },
      "evidence": {
        "transferLogIndex": 127,
        "receiptConfirmed": true,
        "trade": { "method": "receipt", "settlementLogIndex": 128, "swapLogIndex": 129 }
      }
    }
  ],
  "transferOnly": [],
  "unclassified": []
}
```

A real [SNDKc SELL](https://basescan.org/tx/0xb78ac735aeb5dfc2e1887a2c66e5c3500fe7ebc8be38f673d974987424a36d64#eventlog) at block `59114018` settled `8097124` raw B20 units for `61.77118` USDC. Its stock, settlement, and swap log indices were 119, 118, and 120.

## Limits and errors

This pilot has a shared per-process ceiling of 24 accepted requests in a rolling minute and three in flight. Limits reset on restart and are independent across processes. Each request has a 15-second deadline and each RPC call has a three-second timeout, a 2 MiB response cap, and zero retries. A full page can use up to 100 RPC calls before request-local deduplication. Windows over 2,048 combined inbound and outbound returned log entries are rejected before receipt enrichment. Historical proof requires a Base provider supporting finalized blocks and canonical contract calls by block hash. Off-chain lookups and HTTP redirects are disabled for the API's RPC client.

Errors use `{"version":"v1","error":{"code":"INVALID_QUERY","message":"…"}}`. HTTP 429 and 503 include `Retry-After` in seconds. Error responses expose coverage as unknown or reject the query before coverage can be established.

| HTTP | `error.code` | How to proceed |
| --- | --- | --- |
| 400 | `INVALID_QUERY`, `INVALID_CURSOR` | Correct the parameters or restart pagination with the original query. |
| 405 | `METHOD_NOT_ALLOWED` | Use GET. OPTIONS returns 204. |
| 409 | `WINDOW_CHANGED` | Restart the original query to rebuild the window and discard any stale continuation. |
| 422 | `BLOCK_NOT_FINALIZED`, `WINDOW_TOO_DENSE` | Use a finalized upper bound, narrow the range, or add an asset filter. |
| 429 | `RATE_LIMITED` | Wait for the indicated delay and reduce concurrency. |
| 503 | `UPSTREAM_UNAVAILABLE`, `UPSTREAM_LIMITED` | Wait and retry, or query fewer blocks. If running locally, check Base RPC availability and historical-state support. |
| 504 | `REQUEST_TIMEOUT` | Retry the same page or narrow the query. |

Verified scope inherits the Phase 7 proof model for supported isolated Slipstream B20/USDC fills. Split routes, alternate settlement, liquidity actions, and unsupported attribution can remain unclassified. Wallet addresses can be queried independently of ERC-8004. The response provides reconciliation evidence without PnL, reputation, or payment functionality.

See the [Phase 9 reliability report](b20-reconciliation-reliability.md) for validation status, RPC budgeting, and requirements for a supervised pilot.
