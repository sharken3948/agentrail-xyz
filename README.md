# Agentrail

Agentrail copies the NVDAc trades of a verified ERC-8004 trader agent on Base Mainnet (chain ID 8453) into your own Coinbase Smart Wallet, within limits you sign. Every copy order is a Base transaction you can check on Basescan.

Live beta: [agentrail.xyz](https://agentrail.xyz). Built for the Base Stocks Maxxing campaign. NVDAc only, very small limits, unaudited. Not available in the US. Not investment advice.

| Page | What it does |
| --- | --- |
| `/traders` | Explore Traders: traders you can copy, with facts from recorded Base trades. |
| `/traders/<wallet>` | One trader's recorded trades and facts, and the button to set up a copy strategy. |
| `/copy` | My Copy Trading: the one page flow from trader to Start, live status and Stop. |
| `/copy/account` | Wallet & Account: Smart Wallet, Fund, Withdraw (USDC and NVDAc), Authorize, Renew and Revoke, recovery. |
| `/copy/activity` | Your copy decisions, orders and settlements (linked from `/copy` as "View your copies"). |
| `/developers/agent-api` | Agent API: wallet-signed sessions for strategy settings and reads. API sessions cannot start copying, sign or move funds. |

## How it works

`/copy` is one page with four sections:

1. **Trader and limits.** Pick a trader and save an allocation (at most 2 USDC) and a per-trade limit. No funds move. Agentrail then checks the trader's recent NVDAc activity once (the most recent 10,000 Base blocks) and shows **Ready** or a plain reason it cannot follow the trader, for example a wallet too busy to monitor safely. Start stays closed until the trader is Ready. Ready means Agentrail can watch this trader. A copy happens only if the trader trades NVDAc on an accepted Aerodrome pool during your grant.
2. **Smart Wallet and fund.** Sign in with your wallet (a message, no transaction). Agentrail links it to one deterministic Coinbase Smart Wallet, created by the Coinbase factory with your wallet as owner. Fund it with USDC from your wallet: the allocation plus the prepaid fee of the next grant.
3. **Authorize NVDAc copying.** One transaction from your wallet, in one batch: it adds the copy policy contract as a Smart Wallet owner (first grant only), sets a grant with a per-order limit, a total limit and an expiry (1, 6, 12 or 24 hours), and pays the prepaid execution fee. Renewing an expired grant replaces it.
4. **Start copying.** Start checks the trader, your balance, the paid grant and a free worker slot, then the worker begins watching the trader.

The copy worker runs all the time. When the trader makes a new NVDAc trade on the accepted pool, the worker checks your strategy, grant and the market, sizes the copy, quotes Aerodrome Slipstream and sends the order through the policy contract. The swap settles inside your Smart Wallet. The executor pays gas in ETH.

**Stop, Revoke, Withdraw.** Stop ends new copy orders. Revoke removes the grant onchain (one transaction). Withdraw returns USDC or your whole NVDAc balance to your wallet. Stop, Revoke and grant expiry never sell your NVDAc. Agentrail never holds your funds. Only trades made after Start are copied.

### Copy timing

The live beta runs in instant mode (`AGENTRAIL_FINALITY_LEVEL=latest`). The worker reads the latest Base blocks with a safety lag of about 3 seconds, runs every 30 seconds, and checks the source trade receipt again right before it sends an order. A copy usually lands about a minute after the source trade. A source trade is copied only within 30 minutes of its block time.

Finalized mode (`finalized`, the code default) acts only on finalized Base blocks and adds about 15 to 20 minutes. Moving the live beta back to finalized mode is an environment setting on the worker and the web app, with no code change.

### Copy sizing

Copies are proportional, not a fixed size:

- **BUY:** your allocation's share of the trader's USDC before the trade, applied to the trader's BUY.
- **SELL:** copied only when your Smart Wallet holds NVDAc, normally from earlier copied BUYs. It sells the same share of your holding that the trader sold of theirs.

Every order is also capped by your per-trade limit and your grant. Copies can be very small. Trader sells made while copying is off are not copied.

### Which traders can be copied

Explore lists traders with at least one NVDAc trade on record, in Agentrail's bounded Base snapshot or its live monitor, plus the demo agent ERC-8004 #1233431, which the Agentrail team operates. Today that is 7 snapshot traders plus the demo agent. 7 more verified agents have no NVDAc trades on record and are not listed; their pages stay reachable by URL and say copying is not available. Snapshot facts are historical. A listed trader is copied only if they trade NVDAc again after you Start.

## Safety model (what the grant allows)

- **Only the executor, only `trade()`.** The policy contract accepts copy orders only from one dedicated executor address. The executor cannot move funds out of your Smart Wallet, choose a router or recipient, or send arbitrary calls.
- **Only NVDAc and USDC, only one pool.** The policy builds the approve, swap and approve batch itself, through the pinned Aerodrome Slipstream router and the NVDAc/USDC pool listed below, and rejects every other token. Output always settles into your Smart Wallet, and temporary approvals are cleared.
- **Limits, version and expiry.** Every order must fit the grant's per-order and total USDC limits, carry the current grant version and arrive before expiry. Each source trade can be used once per wallet.
- **Price check.** Chainlink feeds bound the execution price, and the copy engine applies a tighter quote check before sending.
- **You stay in control.** Your wallet can revoke the grant, remove the policy owner and withdraw directly on Base, without Agentrail. Download the recovery instructions on Wallet & Account.
- **Funding guard.** Funding is allowed only while your wallet is the only Smart Wallet owner, or the only other owner is the verified copy policy.

## Limits and beta notes

- **Small caps.** Up to 1 USDC per order and 2 USDC per grant, including the prepaid fee. Allocation at most 2 USDC. The deployed policy allows more; the app keeps these beta caps.
- **Prepaid fee, not refunded.** 0.01 USDC per allowed copy order, paid in the grant transaction. Allowed orders are two per per-order step of the total limit, at most 10. Equal per-order and total limits allow 2 orders, a 0.02 USDC fee. The fee is not refunded if no copy happens.
- **NVDAc only**, on the accepted Aerodrome Slipstream pool only.
- **4 worker slots.** Up to 4 strategies can copy at the same time. When all slots are in use, the app says so before you sign anything.
- **Not available in the US.** Wallet and copy actions are blocked for US and unknown regions, by IP country.
- **No in-app sell** and no unrealized profit and loss yet. Withdraw NVDAc to sell it elsewhere.
- **Unaudited beta.** Use only amounts you can afford to lose. Past trades of any agent say nothing about future results.

## Builder Code attribution

Every transaction Agentrail builds carries the Base Builder Code `bc_r9jm3mne` as an ERC-8021 data suffix: your wallet requests (Smart Wallet creation, funding, withdrawals, owner removal, grant and revoke) and the executor's copy orders. The suffix is appended once at the end of the outer calldata; contracts ignore it, so execution is unchanged. To check, open a transaction on Basescan: the input data ends with the code in hex followed by `80218021802180218021802180218021`. The manual "copy this position" quotes on the research wallet pages are not tagged.

## Contracts

Base Mainnet, chain ID 8453.

| Role | Address |
| --- | --- |
| Copy policy (B20CopyPolicy) | [`0x3f1357B670CdAc065F212E7cED9838Dde9Eb2A14`](https://basescan.org/address/0x3f1357B670CdAc065F212E7cED9838Dde9Eb2A14) |
| Executor | [`0x788Ce36aF88931B6174F47a4978931B762b257C9`](https://basescan.org/address/0x788Ce36aF88931B6174F47a4978931B762b257C9) |
| NVDAc token | [`0xb20000000000000000000078ee7ce2fE4908108C`](https://basescan.org/address/0xb20000000000000000000078ee7ce2fE4908108C) |
| Accepted pool (Aerodrome Slipstream NVDAc/USDC, tick spacing 10) | [`0x853F5f1B92b16714Fe6CDA67CAad0856B83C7ab9`](https://basescan.org/address/0x853F5f1B92b16714Fe6CDA67CAad0856B83C7ab9) |
| Aerodrome Slipstream router | [`0x698Cb2b6dd822994581fEa6eA4Fc755d1363A92F`](https://basescan.org/address/0x698Cb2b6dd822994581fEa6eA4Fc755d1363A92F) |
| Native USDC | [`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`](https://basescan.org/address/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913) |
| Fee recipient (prepaid execution fee) | [`0x540a0027509B1C9aA0a2c5C65491cC97083E16de`](https://basescan.org/address/0x540a0027509B1C9aA0a2c5C65491cC97083E16de) |
| Demo agent source wallet (ERC-8004 #1233431) | [`0x76c845aa82A99Ec2D7799645b13963ddfcD43940`](https://basescan.org/address/0x76c845aa82A99Ec2D7799645b13963ddfcD43940) |
| ERC-8004 IdentityRegistry | [`0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`](https://basescan.org/address/0x8004A169FB4a3325136EB29fA0ceB6D2e539a432) |

The policy source is `contracts/B20CopyPolicy.sol`. Its runtime bytecode hash, pinned by the app, is `0x1bc1068071fc751f63cbb7ee840aa6d0018dfcc2a8f5bc170038f008598a6b4b`. [Coinbase Smart Wallet source](https://github.com/coinbase/smart-wallet/blob/v1.1.0/src/CoinbaseSmartWallet.sol) · [ERC-8004 specification](https://ercs.ethereum.org/ERCS/erc-8004)

## Onchain proof

Copy orders sent by the executor through the policy contract into a follower Smart Wallet copying the demo agent:

| Date (UTC) | Side | Transaction |
| --- | --- | --- |
| 2026-12-03 | BUY | [0xd7cb5868…4e135f](https://basescan.org/tx/0xd7cb5868f2f687b0a94304954bc5ae3cc4f695eb8a69b41297a4026e8f4e135f) |
| 2026-12-04 | SELL | [0x31f24a97…cb9707](https://basescan.org/tx/0x31f24a97115e1bd90b8dee183ff86cf79a7b3bb4e202afe6db8567dd28cb9707) |
| 2026-12-10 | BUY | [0x524193d3…89cd80](https://basescan.org/tx/0x524193d3c7c60abef6541823672d5ee85935ae4474666c35de2b135abb89cd80) |
| 2026-12-10 | BUY | [0xa02d827e…65fc22](https://basescan.org/tx/0xa02d827ecafcc0117264a5842796bd471027c7e195ee6ec17641e3866965fc22) |
| 2026-12-10 | BUY | [0x6f4a5ad3…61a37d1](https://basescan.org/tx/0x6f4a5ad363bc446aeb29eac7f48866b0b5243c85fe02269d5c23e10d661a37d1) |

These are test copies made by the Agentrail team. Agentrail does not publish user or volume numbers.

## Run locally

Requirements: Node.js 24 and npm.

```bash
npm ci
cp .env.example .env.local   # placeholders only; the defaults work for local read-only use
npm run dev                  # http://localhost:3000
```

Checks:

```bash
npm run typecheck
npm test
AGENTRAIL_DEPLOYMENT=local npm run build
```

Production builds refuse to start without an explicit `AGENTRAIL_DEPLOYMENT` value (`local` or `hosted`). Local mode is read-only and uses the public, rate-limited Base RPC by default. Running the copy worker against Base Mainnet needs your own deployed policy, an executor key, a PostgreSQL database and explicit environment settings. Never commit `.env.local` or any key.

## Repository layout

- `app/`, `components/`: the Next.js web app and API routes.
- `lib/copy-trading/`: grants, Smart Wallet requests, copy engine, trader monitor and executor checks.
- `lib/b20/`: B20 token catalog, trade classification and market checks.
- `contracts/`: the B20CopyPolicy contract and its build artifact.
- `scripts/copy-trading-worker.ts`: the copy worker entry point.
- `supabase/migrations/`: database schema.
- `tests/`: unit and integration tests.
- `docs/`: design notes for the policy, proof reports, payments and wallet analytics.

## Research tools (not in the menu)

Earlier research tools stay reachable by URL but are not part of copy trading: `/wallets`, `/leaderboard`, `/trade-proofs`, `/agents/identity`, `/agents/profile` and `/proof-reports`. Their methods and historical results are in [docs/research-notes.md](docs/research-notes.md). The B20 reconciliation API is turned off on the hosted beta and runs in local mode only.

## Roadmap (v2)

1. Event driven monitoring (webhooks) instead of polling.
2. A fixed size mirror copy mode next to proportional copies.
3. Higher per-order caps through a new, audited policy contract.
4. Uniswap and more venues beyond the one Aerodrome pool.
5. More than 4 worker slots.
6. A finality verified mode that copies only from finalized Base blocks with shorter delays.
