# Agentrail x402 payments

The current hosted beta requires x402 off at startup. The earlier pilot modes and gateway contract below are historical. Any future paid configuration needs a separate ingress and ledger review.

Payment gating defaults to off. Free proof retrieval and integrity verification remain available. In payment modes, generation and reconciliation validate input and require the configured pilot gateway before handling a quote or authorization in shared mode.

| Resource | Experimental Base USDC price | Atomic units |
| --- | ---: | ---: |
| One page via `GET /api/v1/b20/reconcile` | 0.02 USDC | `20000` |
| One report via `POST /api/v1/proof-reports/generate` or `POST /api/v1/proof-reports` | 0.05 USDC | `50000` |

Set prices in six-decimal atomic units with `AGENTRAIL_X402_RECONCILIATION_UNITS` and `AGENTRAIL_X402_PROOF_UNITS`. The proposed enhanced evidence bundle has no API route. Successful API results can contain partial or empty evidence. Use their coverage fields to interpret them.

## Standard client flow

Agentrail uses x402 HTTP v2, the `exact` EVM scheme and EIP-3009. The Coinbase CDP facilitator uses `/platform/v2/x402`. Settlement uses Circle native USDC at `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` on Base Mainnet (`eip155:8453`). Agentrail implements the server HTTP contract directly. The interoperability test uses the official `@x402/core` and `@x402/evm` packages, both pinned to 2.31.0 for the test. [x402 v2](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md) · [Exact EVM](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_evm.md) · [CDP facilitator](https://docs.cdp.coinbase.com/x402/seller/facilitator) · [Circle USDC](https://developers.circle.com/stablecoins/usdc-contract-addresses)

1. Send the ordinary API request. Use a high-entropy `Idempotency-Key` per intended purchase if the client supports one. A valid unpaid request returns 402 with `PAYMENT-REQUIRED` and an `Agentrail-Payment-Recovery` reference. Retain the reference for support. Check the resource, asset, price and network under your trusted origin and spending policy.
2. Register the stock `ExactEvmScheme` with the SDK's `x402Client` and pass the decoded offer to `createPaymentPayload`. Encode the returned payload as `PAYMENT-SIGNATURE`. The SDK chooses its normal EIP-3009 nonce. `extra.quoteId` and `extra.expiresAt` are echoed by the SDK in the accepted requirements. They identify the quote and its absolute expiration. They require no signer override.
3. Retry the original method, URL, request body and key with that exact header. The ledger binds the signed recipient to a quote issued for the normalized request and gateway subject. It checks the exact amount, Base network, native USDC, recipient and authorization window. It verifies the signature through CDP and atomically claims the payer's nonce before preparing the resource.
4. Agentrail records submission intent before calling CDP once. Delivery requires an independently read, canonical finalized Base receipt. The receipt must match the payer, nonce, signed time window, native USDC recipient and integer amount. Confirmed proof reports are published under their content hash. Successful delivery carries `PAYMENT-RESPONSE`. [CDP pending settlement](https://docs.cdp.coinbase.com/x402/seller/settlement-pending) · [EIP-3009](https://eips.ethereum.org/EIPS/eip-3009)

Phase 16's custom quote nonce conflicted with the official signer, which generates a random nonce and computes `validBefore` relative to signing time. EIP-3009 signs the recipient, payer, amount, nonce and validity window in the token and chain domain. It does not sign the HTTP method, URL or body. Agentrail now uses an operator-approved, distinct recipient per quote as the signed instrument. Editing the echoed offer or retargeting its URL or body cannot change the signed recipient. A global claim in the shared ledger binds each Base payer and authorization nonce to one quote across requests and workers. [Exact scheme request binding](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact.md) · [Stock EIP-3009 signer](https://github.com/x402-foundation/x402/blob/main/typescript/packages/mechanisms/evm/src/exact/client/eip3009.ts)

An unpaid quote has a 120-second hard deadline. The stock client gets a 60-second relative authorization window so an immediately signed authorization fits. At intake, Agentrail checks the actual signed expiry against the hard deadline and bounds its remaining lifetime to 65 seconds, including a five-second allowance for clock skew. Sign promptly. For an expired unsigned offer, obtain a fresh quote before signing. For any previously submitted authorization, reconcile the original attempt first.

## Retry outcomes

| Result | Client action |
| --- | --- |
| 402 with `PAYMENT-REQUIRED` | Inspect the offer. Correct a rejected signature or obtain a fresh quote if the original expired before submission. |
| 402 with failed `PAYMENT-RESPONSE` | The original attempt was rejected by the facilitator or closed using finalized evidence of an expired, unused authorization. Request a successor only as an intentional new purchase. |
| 400 invalid or mismatched payment | Correct the request to match the original offer. Check any prior settlement attempt before requesting a new quote. |
| 409 recorded payment, nonce already claimed, or key conflict | Use the original request, authorization and key for a retry. Keep the recovery reference. |
| 429 or 503 pending | Honor `Retry-After` and retry the same request and authorization. A known pending transaction is checked read-only. |
| 503 uncertain | Keep the original request, authorization and recovery reference. Escalate to the operator. |
| 503 payment disabled | Retain the original authorization for reconciliation. An unsigned request can use the ordinary payment-off API flow when the mode is `off`. |
| 200 reconciliation or 201 proof | Store the result and successful receipt. An identical retry returns the same delivery. |

## Offline interoperability

The browser tester displays payment terms and does not sign or settle. The loopback mock accepts a deterministic test marker and returns synthetic receipts with `Agentrail-Payment-Mode: mock`. Keep real keys and wallet signing out of the marker-based mock flow.

```bash
AGENTRAIL_X402_MODE=off npm test
phase17_tools=$(mktemp -d)
npm install --prefix "$phase17_tools" --ignore-scripts --no-save \
  @x402/core@2.31.0 @x402/evm@2.31.0
AGENTRAIL_X402_MODE=off node --conditions=react-server --import tsx \
  scripts/test-x402-interoperability.ts "$phase17_tools"
```

The official SDK integration uses an unfunded ephemeral key, in-process handlers, the CDP wire adapter with a local fixture transport, and synthetic Base receipts passed through the real canonical receipt verifier. It verifies `402 → 503 pending → 201 delivery → 201 replay` for proof generation and `402 → 200 delivery → 200 replay` for reconciliation. Each purchase uses one facilitator verification, one submission and one generation or scan. It also rejects a captured signature when retargeted to a different quote. No network transport is used during the test.

## Recipient custody and activation gates

`AGENTRAIL_X402_RECIPIENT_XPUB` is a public extended key from a dedicated hardened Base settlement branch under approved offline custody. The server rejects a private key or a root or unhardened branch. Each random 128-bit quote ID maps to five non-hardened BIP-32 child indices, most significant first, of widths 4, 31, 31, 31 and 31. The USDC recipient is the resulting child's Ethereum address. Store the full child path derivation procedure with the offline custody records. Protect the xpub from unnecessary disclosure and never export a non-hardened child private key. Before a paid pilot, prove that offline custody independently derives and controls several sample recipients from quote IDs. Rehearse reconciliation and sweeping using a separate authorized test environment and model per-address gas, operational cost, backup, and key rotation. [BIP-32 public derivation](https://github.com/bitcoin/bips/blob/master/bip-0032.mediawiki) · [Recipient inventory and sweep readiness](recipient-custody.md)

CDP processing requires shared storage, an authenticated private gateway with a configured opaque pilot subject, the dedicated public wallet branch, a Base confirmation RPC, and both `AGENTRAIL_X402_MODE=cdp` and `AGENTRAIL_X402_LIVE_ENABLED=true`. Keep these switches off for release validation. Retain the durable nonce and delivery markers across restarts and backups. Require Phase 9 live validation, desktop/mobile checks, shared failover rehearsal, and an explicitly authorized CDP acceptance exercise before processing live payments. [Pilot readiness](pilot-readiness.md) · [Settlement recovery runbook](x402-recovery.md)
