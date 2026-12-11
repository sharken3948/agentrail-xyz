# B20 copy policy and fork verification

> **Current status (beta).** The live app keeps caps of 1 USDC per order and 2 USDC per grant, including the prepaid fee, below the policy limits described here. The live beta copies in instant mode (latest Base blocks, about a minute after the source trade); the finalized steps below record the original pilot runbook. See the README for current behavior.

Agentrail’s dedicated account uses Coinbase Smart Wallet v1.1. Base’s deployed Account Policies manager provides expiry and uninstall. Its published modules cover Morpho. Spend Permissions govern transfers and do not validate a B20 swap or its settlement. The fork uses a non-upgradeable owner contract with a fixed swap interface. The executor address is registered with that contract and receives no Smart Wallet owner slot or ERC-1271 signing capability. [Base Account Policies](https://github.com/base/account-policies#deployments) · [Coinbase Smart Wallet v1.1](https://github.com/coinbase/smart-wallet/tree/v1.1.0/src) · [SpendPermissionManager](https://github.com/coinbase/spend-permissions)

## NVDAc-only pilot policy

- NVDAc paired with native Base USDC through the pinned Aerodrome Slipstream V3 router and exact tick-10 pool. The factory mapping is checked during execution. The policy rejects every other token before swap execution.
- The wallet receives all output. The module constructs the exact approval, swap and allowance reset. It checks amounts and allowance again before recording the trade.
- The wallet authorizes one executor, up to 50 USDC per order and up to 1,000 USDC cumulative, for at most seven days. Both BUY and SELL debit the cumulative budget by USDC notional. Every authorization advances a grant version. Orders carry that version, so replacing a grant for the same executor leaves earlier orders invalid. Wallet owners cannot be registered as executors. The grant also binds to the wallet's next owner index, so removing and reinstalling the policy requires a fresh grant. Reauthorization preserves spent source identifiers.
- The quote expires within 60 seconds and before the grant. Chainlink anchors a 2% execution bound using raw token units. Both feeds must have valid answers updated within 24 hours, and the USDC feed must be between $0.98 and $1.02. The Copy Engine still applies its tighter quote slippage checks before submission.
- The executor cannot supply a router, recipient, arbitrary calldata or native gas value. The policy debits budget and consumes the source transaction hash and log index atomically for each wallet. The onchain contract protects against reuse of the same identifier. The Copy Engine verifies source provenance off-chain, so the executor remains trusted to submit genuine signals within the wallet’s bounds.
- The primary wallet can call `revoke()`, remove the module owner, and withdraw directly on Base independent of Agentrail. Stop blocks the worker from submitting new orders. The onchain revoke is the authoritative cancellation when another executor or an in-flight transaction is involved.

The no-argument constructor requires Base chain ID 8453 and the pinned Aerodrome router code hash and factory. The same code-hash and factory checks apply to every trade. The hosted preview reviews signals. Automatic submission is an opt-in mode of the operator-run copy worker, backed by the existing isolated Supabase journal.

The earlier seven-market policy is immutable and its grants have no token field. An NVDAc-only pilot needs a separately deployed instance of the restricted policy. Verify the replacement runtime, confirm the old policy is absent from the trading wallet's owners, and use the existing owner and grant flow for the replacement. The worker now accepts the NVDAc-only runtime hash.

## Read-only NVDAc verification

Run the checks against a loopback Base fork with Anvil 1.10.1. They temporarily override the runtime, owner slot, fixture grant, and test balances in each call and verify EVM execution against the pinned Base wallet, tokens, router, pool, and oracles.

```sh
anvil --hardfork base:Denim --accounts 0 --disable-default-create2-deployer --fork-url https://base-rpc.publicnode.com --fork-block-number 65645505 --chain-id 8453 --host 127.0.0.1 --port 4399 --no-mining
node --conditions=react-server --import tsx scripts/test-nvdac-policy-simulation.ts
```

| NVDAc-only artifact | Keccak-256 |
|---|---|
| Creation bytecode | `0xe0dd2c69314a1106e35b5420647e8f874da88d519c1e2c137469457cdf1e32cb` |
| Runtime bytecode | `0x1bc1068071fc751f63cbb7ee840aa6d0018dfcc2a8f5bc170038f008598a6b4b` |

## Base Mainnet deployment runbook

Use Base chain ID `8453` and deploy from `0x8952b45a7BDcc36fa36103f65cE90Ab70b177727`, the follower's primary owner and the signer that deployed the earlier policy. The creation transaction has an empty destination, zero ETH value, and exactly the artifact's creation bytecode as input. The constructor takes zero arguments.

At Base block `65651836`, the signer held `0.000169545034231328 ETH` and its confirmed and pending nonce were both `8`. Direct CREATE at that nonce predicts `0x3f1357B670CdAc065F212E7cED9838Dde9Eb2A14`. The constructor simulation returned the exact artifact runtime and gas estimation returned `1,777,923` gas.

| Deployment fee at block 65651836 | ETH |
|---|---:|
| L2 execution at 0.006 gwei | 0.000010667538 |
| L1 data estimate | 0.000000618129343576 |
| Operator fee | 0 |
| **Estimated total** | **0.000011285667343576** |
| Buffered budget with a 1,955,716 gas limit, 0.011 gwei fee cap and L1 data fee upper bound | 0.000022542259271285 |

### Before approval

Set `BASE_RPC_URL` to a trusted Base Mainnet endpoint. Recheck the signer balance, pending nonce, constructor result and gas immediately before approval.

```bash
set -euo pipefail
DEPLOYER=0x8952b45a7BDcc36fa36103f65cE90Ab70b177727
ARTIFACT=contracts/B20CopyPolicy.artifact.json
INITCODE=$(jq -er .bytecode "$ARTIFACT")
EXPECTED_RUNTIME=$(jq -er .deployedBytecode "$ARTIFACT")
EXPECTED_CREATION_HASH=0xe0dd2c69314a1106e35b5420647e8f874da88d519c1e2c137469457cdf1e32cb
EXPECTED_RUNTIME_HASH=0x1bc1068071fc751f63cbb7ee840aa6d0018dfcc2a8f5bc170038f008598a6b4b

test "$(cast chain-id --rpc-url "$BASE_RPC_URL")" = 8453
test "$(cast keccak "$INITCODE")" = "$EXPECTED_CREATION_HASH"
test "$(cast keccak "$EXPECTED_RUNTIME")" = "$EXPECTED_RUNTIME_HASH"
cast balance "$DEPLOYER" --ether --rpc-url "$BASE_RPC_URL"
NONCE=$(cast nonce "$DEPLOYER" --block pending --rpc-url "$BASE_RPC_URL")
cast compute-address "$DEPLOYER" --nonce "$NONCE"
test "$(cast call --from "$DEPLOYER" --rpc-url "$BASE_RPC_URL" --create "$INITCODE")" = "$EXPECTED_RUNTIME"
cast estimate --from "$DEPLOYER" --rpc-url "$BASE_RPC_URL" --create "$INITCODE"
```

Refresh the fee parameters from the current Base block and `eth_maxPriorityFeePerGas`. The snapshot used a `1,000,000 wei` priority cap and `11,000,000 wei` max fee per gas. Its gas limit was the estimate plus 10%, rounded up. For the complete estimate, add `getL1Fee(bytes)` for the serialized unsigned type-2 creation transaction and `getOperatorFee(uint256)` for the estimated gas. Both functions are on `0x420000000000000000000000000000000000000F`. For the funded budget, use the gas limit times the fee cap, `getL1FeeUpperBound(uint256)` with the unsigned transaction's byte length, and `getOperatorFee(uint256)` at the gas limit.

### Submit after explicit approval

With the approved signer loaded in a Foundry keystore, check that `cast wallet address --account "$AGENTRAIL_DEPLOY_KEYSTORE"` returns the deployment signer. Set `GAS_LIMIT`, `MAX_FEE_WEI` and `TIP_WEI` to the refreshed values. Submit one type-2 creation transaction and record its hash.

```sh
cast send --chain 8453 --rpc-url "$BASE_RPC_URL" --account "$AGENTRAIL_DEPLOY_KEYSTORE" \
  --from "$DEPLOYER" --nonce "$NONCE" --value 0 --gas-limit "$GAS_LIMIT" \
  --gas-price "$MAX_FEE_WEI" --priority-gas-price "$TIP_WEI" --create "$INITCODE"
```

### Verify after deployment

Use the mined receipt's address and compare it with the CREATE prediction for the nonce used. Run the checks in the same shell as the preflight.

```bash
RECEIPT=$(cast receipt "$DEPLOY_TX_HASH" --confirmations 2 --json --rpc-url "$BASE_RPC_URL")
POLICY=$(jq -er 'select(.status == "0x1") | .contractAddress' <<< "$RECEIPT")
cast rpc --rpc-url "$BASE_RPC_URL" eth_getTransactionByHash "$DEPLOY_TX_HASH" | jq -e \
  --arg from "$DEPLOYER" --arg input "$INITCODE" \
  '(.from | ascii_downcase) == ($from | ascii_downcase) and
   .to == null and .chainId == "0x2105" and .type == "0x2" and .value == "0x0" and .input == $input'
DEPLOYED_RUNTIME=$(cast code "$POLICY" --rpc-url "$BASE_RPC_URL")
test "$DEPLOYED_RUNTIME" = "$EXPECTED_RUNTIME"
test "$(cast keccak "$DEPLOYED_RUNTIME")" = "$EXPECTED_RUNTIME_HASH"

cast call "$POLICY" 'market(address)(address,address)' 0xb20000000000000000000078ee7ce2fE4908108C --rpc-url "$BASE_RPC_URL"
cast call "$POLICY" 'market(address)(address,address)' 0xb2000000000000000000002D0BA3164cc74f58B7 --rpc-url "$BASE_RPC_URL"
cast call "$POLICY" 'grants(address)(address,uint64,uint64,uint64,uint64,uint64)' 0x072fBA5f7Cb54073E56749E1BF2950Fe77efE13A --rpc-url "$BASE_RPC_URL"
```

Require the NVDAc pool `0x853F5f1B92b16714Fe6CDA67CAad0856B83C7ab9` and feed `0x04689a41629776563E6822F76f2e57D148d28513`, two zero addresses for GOOGLc, and an empty grant for the follower. Record the verified address for `AGENTRAIL_COPY_POLICY_ADDRESS` in the later pilot setup. The worker checks chain ID and runtime hash at startup and the sender checks both again before signing. Follower setup, grant authorization, funding and worker start require separate approval.

## Agent 1233431 live pilot

The standard EIP-1559 deployment requires approval to use `0.000023 ETH` as a preflight estimate threshold while accepting the separate L1 fee charged at inclusion. The signed transaction cannot enforce that threshold as an all-in ceiling. Only configure `AGENTRAIL_COPY_POLICY_ADDRESS` with the address from a confirmed creation receipt that passes the runtime checks above.

| Pilot setting | Value |
|---|---|
| Source and Agent ID | `0x76c845aa82A99Ec2D7799645b13963ddfcD43940`, `1233431` |
| Follower owner | `0x8952b45a7BDcc36fa36103f65cE90Ab70b177727` |
| Follower Smart Wallet | `0x072fBA5f7Cb54073E56749E1BF2950Fe77efE13A` |
| Dedicated executor | `0x788Ce36aF88931B6174F47a4978931B762b257C9` |
| Strategy draft | `allocation: "0.09"`, `tradeLimit: "0.01"` |
| Grant | `10,000` raw USDC per order on either side, `20,000` raw USDC cumulative, expiry at recent Base block time plus `3600` seconds |
| Market | NVDAc/USDC, Aerodrome Slipstream tick spacing `10` |

The finalized bootstrap BUY is block `65537073`, swap log `133`. Its settlement was `10,000` raw USDC for `6,775` raw NVDAc. Start a fresh monitoring revision after that fill and before the pilot source BUY. If the saved strategy is already monitoring, pause it before resuming so the revision and start timestamp advance. Confirm the cutoff is newer than the bootstrap and the journal has no unresolved bootstrap order. The signal selector rejects timestamps at or before the revision start, and the journal and policy protect against a second submission of a consumed source event. [Bootstrap receipt](https://basescan.org/tx/0x65bdd7bf25f22d9df88c9b90df4c9c74a93bba9c5dad28794291ec1f1bd15fc3)

### Authorized execution sequence

1. Deploy once after the fee authorization changes. Verify the creation receipt and runtime, then configure the existing worker with that verified address and its isolated journal. Save the draft with the source above, a `0.09 USDC` allocation and a `0.01 USDC` trade limit.
2. From the follower owner, transfer exactly `90,000` raw Base USDC to the follower. Submit the existing wallet batch from `forkAuthorizationRequest` to add the verified policy owner and authorize the executor with the grant above. Verify the executor address, limits, expiry, grant version, wallet owners and zero used budget.
3. With activation approved, establish the fresh monitoring revision and verify the bootstrap cutoff. Wait until the latest Base timestamp exceeds the revision's `updatedAt`. From the source, approve the pinned router for exactly `10,000` raw USDC if needed. Use the pinned `exactInputSingle` route to buy NVDAc with that amount, returning it to the source and applying a fresh quote limit. After finality, run the existing worker in `once` mode for the follower owner and verify exactly one follower COPY BUY receipt and its measured NVDAc fill.
4. From the source, quote an exact-output SELL of `9,000` raw USDC. Proceed only if the quoted maximum input fits inside the NVDAc received in the new source BUY. Approve only that input limit if needed. Execute via the pinned `exactOutputSingle` route with the source as recipient. After finality, verify one follower COPY SELL receipt. The engine sizes the follower SELL from the actual source fill and opening holdings, so its USDC amount will typically be below the source SELL. Verify both source identifiers were consumed once and total grant usage stays within `20,000` raw USDC.
5. Stop the strategy and worker, then reconcile submitted receipts. From the owner, revoke the grant through the follower, remove the verified policy owner by its actual index and owner bytes, and withdraw remaining USDC and NVDAc to the primary owner. Clear any residual source-router allowance to zero. Confirm the follower is owner-only again with no active grant.

Approve funding, the owner authorization batch, source approvals and swaps, strategy and worker activation for the two follower copies, and cleanup before running those steps. Refresh the market, balances and gas quotes at execution time. The read-only test runner accepts `--live-fees` with `BASE_RPC_URL` set to a Base RPC to price the fork gas estimates using current L2, L1 data and operator fees.

## Agent 1233431 SELL follow-up

Reuse policy `0x3f1357B670CdAc065F212E7cED9838Dde9Eb2A14` and the existing Smart Wallet and dedicated executor. The previous automatic COPY BUY is reconciled, and its source transaction `0x72a9a4a930e649e39119b369331e8d4fb596142f393a9743077a8569e5851011`, swap log `313`, remains consumed onchain. The earlier bootstrap event is excluded by the fresh monitoring revision. The policy supports both directions. This sequence limits the run to one SELL by starting with zero follower USDC, admitting the one finalized SELL signal, and authorizing exactly the SELL's calculated USDC amount as both the per-order and cumulative limit.

1. On Base, verify the policy runtime, owner-only follower, empty grant, zero follower USDC, and historical BUY receipts in the journal. After approval, transfer exactly `6,669` raw NVDAc from the owner directly to the Smart Wallet with the NVDAc contract's `transfer(address,uint256)`. Confirm the wallet received all `0.00006669 NVDAc`. The existing ETH balances pay fees. Set the strategy draft to the same source, with `0.005 USDC` for both the sizing allocation and trade limit.
2. Catch the existing source monitor up to finalized Base. Start a fresh monitoring revision before the new source trade and verify its cutoff excludes both earlier BUYs. Leave the execution worker stopped and the policy detached while Base finalizes the source trade.
3. Quote a source `0.009 USDC` exact-output SELL on the pinned tick-10 Aerodrome Slipstream pool with the source as recipient. With zero allowance, approve only the latest quote's maximum NVDAc input, capped by the prior source BUY's `6,685` raw NVDAc. Simulate and submit one `exactOutputSingle` SELL. Keep the transaction hash and swap log index.
4. After source finality, verify the Copy Engine's next eligible signal matches that exact SELL. Use the proven source opening holdings and actual fill to calculate follower USDC notional, then check a fresh follower quote against its proportional token limit and the policy oracle. Install the policy and grant the existing executor the calculated notional as **both** the per-order and cumulative USDC limits, up to `5,000` raw USDC. Set expiry to a recent Base block timestamp plus `900` seconds. The engine's signal also expires 30 minutes after the source block timestamp. Proceed only when enough of that signal window remains to confirm the grant and get a fresh execution quote.
5. Run the existing worker in `once` mode for the follower owner. Verify a distinct automatic COPY SELL with the executor as sender, matching policy settlement, consumed source event and fully spent grant. Stop monitoring, reconcile any submitted transaction, revoke the grant, remove the policy owner by its verified index and withdraw remaining USDC and NVDAc to the owner. Clear any residual source NVDAc router allowance and verify the follower returns to owner-only with no grant.

The read-only fork command for this sequence is `node --conditions=react-server --import tsx scripts/test-nvdac-sell-simulation.ts` with the current Base fork on port `4399` and native B20 enabled. It uses state overrides scoped to each `eth_call` and gas estimate.

## Reproduce the fork test

Run native Base Anvil with `--base --fork-block-number 65058788 --host 127.0.0.1 --port 4398` and a trusted read-only Base archival upstream. Install pinned `solc@0.8.30` in a temporary directory and run the test against a fresh fork.

```sh
node --conditions=react-server --import tsx scripts/test-copy-authorization-fork.ts /absolute/path/to/node_modules/solc
```

Append `--artifact=contracts/B20CopyPolicy.artifact.json` to export the compiler settings, ABI, creation bytecode, and runtime bytecode. Append `--compile-only` to print both bytecode hashes without a node. The full runner deploys beyond the old 32-block window, checks that the creation transaction contains exactly the compiled bytecode, and compares the full mined runtime byte for byte.

The test seeds the primary and source wallets on the fork and funds the trading account with a local 1 USDC transfer. The grant allows 0.50 USDC per order and 1 USDC in cumulative BUY and SELL notional. It uses ERC-8004 identity 17878 and the existing monitor to prove source transactions mined on the fork. For durable order testing, apply the existing Agentrail Postgres schema to a disposable loopback instance on port 55489 and append `--postgres`. Each run uses a fresh namespace. The executor adapter persists intent before sending and recovers a lost send response by matching the wallet and signal in the policy's settlement event and verifying the exact transaction. An ambiguous submission stays blocked from resend.

Append `--pilot-executor` to exercise the dedicated executor. After deploying the policy on a verified loopback Base fork, the runner switches the local signing domain to chain ID 31337. Evidence reads still use the verified Base fork state. This mode uses the 1 USDC per-order, 2 USDC cumulative and one-hour grant with a 1 USDC deposit. It persists the signed transaction hash before broadcasting and uses that hash to recover the receipt after an interrupted response.

For an approved live run, the local operator worker reads the dedicated key from `~/.config/agentrail/copy-pilot-executor.key`. The key file must be owner-only. The worker requires `AGENTRAIL_COPY_WORKER=1`, `AGENTRAIL_COPY_POLICY_ADDRESS`, a single bound strategy owner and the existing isolated staging database configuration. It verifies the policy runtime on Base before accepting orders. Use the strategy, deposit and grant values in the Agent 1233431 live pilot section.

The worker scans one source per cycle, advances finalized checkpoints and retains the existing 96-scan daily admission limit. Its 10,000-block window uses the same seven filtered log queries in the normal path, with at most 12 transfer logs enriched per scan. During a live grant it polls every two minutes, then stops scanning for orders at grant expiry while retaining receipt recovery.

Use `--grant-replacement-only` to verify the compiled fork runtime and check that removing and reinstalling the policy owner and replacing the grant both invalidate earlier orders. This also checks that the policy rejects an executor address already registered as a wallet owner.

The earlier grant-version regression used creation bytecode hash `0x186377bb4dcdf4b36f6904b35fddb9face5e30536b32e68816f54c626f412731` and mined runtime hash `0x25bd5a60bca37759f493aa96f70030b3da312bd53c2a2f05ec8f89b44d5965ca`. The original order reverted after regrant, leaving the trading account balance and grant spend unchanged. The same swap under the new grant version passed simulation. Those hashes predate the owner-index binding and Base deployment constructor.

## Earlier seven-market policy verification

The earlier fork creation transaction used the seven-market creation bytecode with zero constructor arguments. The mined runtime matched that artifact byte for byte. Compilation used solc 0.8.30, Prague, and optimizer runs of 200.

| Bytecode | Keccak-256 |
|---|---|
| Creation | `0xda62b62bb7fa9dc40957ca0e9b04d7f106960b147d7fdf6e87b641f666a4a707` |
| Runtime | `0x3bd2fe3331bb73dd796745aed39f207266aadfd2b2c44cfea9eacee70281875f` |

| Fork action | Amount | Local receipt hash |
|---|---|---|
| NVDAc BUY | 0.50 USDC → 0.00326318 NVDAc | `0x07935bd0e9e956f7836c201ee67b32b5fc290d008791e416b7305632ed5e9f26` |
| NVDAc SELL with lost response and Postgres journal recovery | 0.00256176 NVDAc → 0.391751 USDC | `0xdc3ce823de1cec07bd8b0760d447a34e9c76967f529a1ec419d5a034377d4bcf` |
| Primary owner revocation after Stop | n/a | `0x06c9ba11165c776a71ce95640db1482be07dd6c096a118f023546cc071c1a7eb` |
| Primary owner USDC withdrawal | 0.891751 USDC | `0x99536accd9282feaff54dfca21d66408082c18ba268493cd23d8d380795b4398` |
| Primary owner NVDAc withdrawal | 0.00070142 NVDAc | `0x2d1cf064be0a13625b94bfa702518cc34e395968ffadd26da4a65c245f55a5b7` |

The fork checked the seven allowed pool registrations and oracle responses. A read-only Mainnet check at block `65145494` confirmed the pinned router, factory, V3 tick-10 NVDAc pool, and both oracle responses. The 1 USDC BUY and exact-output SELL quotes passed the policy oracle bounds with the engine’s 1% slippage limits. Recheck at execution time because pool and oracle state can change. [Base block 65145494](https://basescan.org/block/65145494)

## Earlier fork settlement receipts

These receipts record the full flow before the grant-version change.

| Copy | Input | Output | Local receipt hash |
|---|---:|---:|---|
| NVDAc BUY | 5 USDC | 0.03264232 NVDAc | `0xf0d72673744461d26e566f9e427492e2ad05c8f9fc1fa1702bac699fd123efc9` |
| NVDAc SELL | 0.00639953 NVDAc | 0.979391 USDC | `0x3c9df71ca5b52295cb5d683f0cfbf0085f0f9e7c59c7274a7b53727d46b29c87` |

The fork rejected blocked tokens, arbitrary routing and transfers, excess spending, replay, a mismatched wallet, a mismatched executor, an adverse price limit, and expired and revoked grants. The primary wallet revoked the grant, withdrew USDC and NVDAc directly, and removed the module owner. Pause and stop blocked the local execution adapter before submission. The recorded deposit was `0xa2716a673a3e8acad1d102f6f4c3fbb4e58eee7b35a83724879c6e789cf95e75`. The verified realized result before gas was −0.000859 USDC. The portfolio omits PnL when the initial cost basis or intervening token movements cannot be proven.

| Wallet action | Local receipt hash |
|---|---|
| Authorize the restricted executor | `0x6e751eb1b8571b83aaf5a333c184cd343539961eb5e7289f9c9d885e3b784090` |
| Revoke the grant | `0x06c9ba11165c776a71ce95640db1482be07dd6c096a118f023546cc071c1a7eb` |
| Withdraw USDC | `0x1ed8a70808fb1a93d96f6e20daf06e3bc43cf9afbee993033a063961512a1599` |
| Withdraw remaining NVDAc | `0x77df1555a1e967fe861885aec539bf745e24c3ba37aaabcc3574fcfaf9b95b56` |
