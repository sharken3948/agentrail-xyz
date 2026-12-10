# x402 settlement recovery

This is the historical Phase 17 recovery procedure. Phase 25 hosted startup requires both payment controls off. Reopening checkout or recovery delivery requires a separate review of the Vercel ingress and PostgreSQL ledger.

Keep payment processing off during review. The recovery command accesses the authoritative shared ledger and reads Base. It has no facilitator, signing or broadcast path. Leave a payment unresolved whenever authoritative evidence is incomplete.

| Ledger state | Meaning and next action |
| --- | --- |
| `quoted` | No durable settlement attempt. A verification failure or timeout cannot submit a transaction. The original authorization can retry while its quote is valid. |
| `submitting` | Submission intent was written. A lost acknowledgement, timeout or missing transaction hash can leave this state. Never resubmit. Recover the transaction hash or prove the original authorization expired unused. |
| `pending` | A transaction hash is recorded, including CDP's documented HTTP 500 `settlement_pending` response. The ordinary client retry only reads chain evidence. It never calls settle again. |
| `confirmed` | The canonical receipt matches exactly. The staged payload is eligible for delivery. |
| `delivered` | The original result and receipt can be replayed for the exact original request. |
| `rejected` | CDP gave a definitive rejection, or two providers proved the authorization expired unused. The old quote and nonce cannot settle again through Agentrail. |

The durable authorizer and nonce marker survives quote expiration and ambiguous failures. A payment with a known but contradictory receipt remains quarantined. A nonce reported as used can represent cancellation as well as settlement. Only an independently checked receipt can confirm delivery.

## Operator procedure

1. Freeze new purchases. Halt any existing checkout workers before switching to recovery delivery. Use `AGENTRAIL_X402_MODE=off` or `recovery` and `AGENTRAIL_X402_LIVE_ENABLED=false`. Preserve the shared primary, namespace and gateway subject mapping. Require an authorized operator and retain a private incident record.
2. Take the `Agentrail-Payment-Recovery` reference from the original request's 402 or signed retry. The original method, URL, body, authorization, authenticated subject and idempotency key are required for eventual delivery. Never copy payment signatures or provider keys into an incident ticket.
3. Configure two independently operated HTTPS Base Mainnet archive RPCs in `AGENTRAIL_X402_CONFIRM_RPC_URL` and `AGENTRAIL_X402_RECOVERY_RPC_URL` on the operator host. Configure the existing shared ledger settings using the approved secret store. With explicit operator opt-in, inspect the record.

```bash
export AGENTRAIL_X402_MODE=off AGENTRAIL_X402_LIVE_ENABLED=false
export AGENTRAIL_X402_OPERATOR_RECOVERY=1
node --conditions=react-server --import tsx scripts/recover-x402-settlement.ts inspect "$reference"
```

4. Use the recorded transaction hash or obtain a candidate from CDP support or bounded read-only Base logs. Match Circle USDC's `AuthorizationUsed` using the inspected payer and nonce. The command rechecks chain ID, successful receipt, canonical finalized block and time window, and adjacent authorization and native USDC transfer logs for the exact payer, recipient, amount and nonce on both providers. The candidate hash alone proves nothing. After the 30-second original-attempt window, run this command with the validated candidate.

```bash
node --conditions=react-server --import tsx scripts/recover-x402-settlement.ts confirm "$reference" "$transaction_hash"
```

5. If the transaction is still unknown, wait until the finalized chain timestamp has reached the signed expiry. Use the following command only to try to close an expired, unused authorization. It independently reads Circle USDC's `authorizationState(payer, nonce)` by canonical finalized block hash on both providers. Both must return `false` at or after the expiry. Missing evidence, a used or canceled nonce, RPC disagreement, or an immature block leaves the record unchanged.

```bash
node --conditions=react-server --import tsx scripts/recover-x402-settlement.ts close-unused "$reference"
```

6. If the state changed concurrently, inspect the record again. Verify the stored disposition. To release a confirmed result while checkout stays disabled, start the authenticated origin in `AGENTRAIL_X402_MODE=recovery`, with `AGENTRAIL_X402_LIVE_ENABLED=false`. This mode configures no facilitator and issues no quotes. It only delivers already confirmed or delivered records when the client retries the original signed request. Unsigned metered endpoints remain paused in this mode. Free report retrieval and integrity verification remain available.
7. Keep the recovery reference and disposition in the private incident record and retain the ledger and nonce marker. Do not issue replacement terms while the case is unresolved. The operator command sends no refunds. Infrastructure failover with possible loss of acknowledged writes requires a separate operator decision before reopening checkout.

Phase 17 uses a new payment ledger version. Phase 15 and 16 used local mock and fixture records. Earlier namespaces remain intact and are not eligible for Phase 17 delivery. Any unexpectedly discovered older operational record requires separate review. [CDP settlement reconciliation](https://docs.cdp.coinbase.com/x402/seller/settlement-pending)
