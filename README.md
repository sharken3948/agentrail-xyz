# Agentrail

Agentrail is a copy trading app for tokenized stocks (B20 tokens) on Base Mainnet. You pick a verified onchain trading agent, give a small and time-limited permission to your own Smart Wallet, and Agentrail copies that agent's trades into your wallet. Every copy order is a real Base transaction that anyone can check on Basescan.

Live app: https://agentrail.xyz

Agentrail is a beta built for the Base Stocks Maxxing campaign. It currently supports one token (NVDAc) and one demo agent that we operate ourselves.

## How it works

1. **Sign in.** You connect your wallet on Base and sign a message. No transaction is sent.
2. **Smart Wallet.** Agentrail creates a Smart Wallet (Coinbase Smart Wallet) owned by your wallet. You fund it with a small amount of USDC. You can withdraw USDC and NVDAc at any time.
3. **Bounded grant.** You sign one transaction from your wallet that does three things in a single batch: it adds the Agentrail copy policy contract as an owner of the Smart Wallet, sets a grant with a per order cap, a total cap and an expiry, and pays a small prepaid execution fee. The policy contract enforces these limits onchain. It only allows swaps between USDC and NVDAc on one verified Aerodrome pool, checks the price against a Chainlink feed, and only accepts orders from one executor address.
4. **Executor.** A dedicated executor wallet sends the copy orders. It can only call `trade` on the policy contract. It cannot move funds out of your Smart Wallet, and every order must fit inside your grant.
5. **Copy worker.** An always-on worker watches the source agent's wallet. When it sees a new NVDAc trade, it checks your strategy, your grant and the market, sizes the order to your allocation, and asks the executor to submit it. A source trade is only copied within 30 minutes of its block time.
6. **Stop and revoke.** Stop pauses copying. Revoke removes the grant onchain. Stopping does not sell your NVDAc.

### Instant mode and finalized mode

The copy worker can read the chain in two ways. One setting (`AGENTRAIL_FINALITY_LEVEL`) controls the worker and the web app together.

- **Instant mode (`latest`).** The worker reads the latest confirmed blocks with a short safety lag of about 3 seconds and runs every 30 seconds. Right before sending an order it checks the source trade receipt again. This is the mode used in the live beta. Source trade to copy took 36 seconds and 63 seconds in our two production tests.
- **Finalized mode (`finalized`, the default).** The worker only acts on finalized blocks and runs every 120 seconds. This is safer against chain reorganizations but adds about 15 to 20 minutes of delay on Base.

## Onchain addresses (Base Mainnet, chain id 8453)

| Role | Address |
|---|---|
| Copy policy contract (B20CopyPolicy) | [`0x3f1357B670CdAc065F212E7cED9838Dde9Eb2A14`](https://basescan.org/address/0x3f1357B670CdAc065F212E7cED9838Dde9Eb2A14) |
| NVDAc token | [`0xb20000000000000000000078ee7ce2fE4908108C`](https://basescan.org/address/0xb20000000000000000000078ee7ce2fE4908108C) |
| Executor | [`0x788Ce36aF88931B6174F47a4978931B762b257C9`](https://basescan.org/address/0x788Ce36aF88931B6174F47a4978931B762b257C9) |
| Treasury (execution fee recipient) | [`0x540a0027509B1C9aA0a2c5C65491cC97083E16de`](https://basescan.org/address/0x540a0027509B1C9aA0a2c5C65491cC97083E16de) |
| Demo agent source wallet (ERC-8004 agent #1233431) | [`0x76c845aa82A99Ec2D7799645b13963ddfcD43940`](https://basescan.org/address/0x76c845aa82A99Ec2D7799645b13963ddfcD43940) |
| Demo Smart Wallet | [`0x072fBA5f7Cb54073E56749E1BF2950Fe77efE13A`](https://basescan.org/address/0x072fBA5f7Cb54073E56749E1BF2950Fe77efE13A) |

The policy source is in `contracts/B20CopyPolicy.sol`. Its runtime bytecode hash is `0x1bc1068071fc751f63cbb7ee840aa6d0018dfcc2a8f5bc170038f008598a6b4b`.

## Onchain proof

Copy orders, all sent by the executor through the policy contract into the demo Smart Wallet:

| Date (UTC) | Side | USDC | NVDAc (raw, 8 decimals) | Transaction |
|---|---|---|---|---|
| 2026-12-03 19:00:22 | BUY | 0.010000 | 6,669 | [0xd7cb5868...4e135f](https://basescan.org/tx/0xd7cb5868f2f687b0a94304954bc5ae3cc4f695eb8a69b41297a4026e8f4e135f) |
| 2026-12-04 13:43:46 | SELL | 0.005000 | 3,467 | [0x31f24a97...cb9707](https://basescan.org/tx/0x31f24a97115e1bd90b8dee183ff86cf79a7b3bb4e202afe6db8567dd28cb9707) |
| 2026-12-10 14:04:33 | BUY | 0.005681 | 4,290 | [0x524193d3...89cd80](https://basescan.org/tx/0x524193d3c7c60abef6541823672d5ee85935ae4474666c35de2b135abb89cd80) |
| 2026-12-10 16:55:12 | BUY | 0.006322 | 4,966 | [0xa02d827e...65fc22](https://basescan.org/tx/0xa02d827ecafcc0117264a5842796bd471027c7e195ee6ec17641e3866965fc22) |
| 2026-12-10 18:07:42 | BUY | 0.002941 | 2,330 | [0x6f4a5ad3...61a37d1](https://basescan.org/tx/0x6f4a5ad363bc446aeb29eac7f48866b0b5243c85fe02269d5c23e10d661a37d1) |

Grants and revoke on 2026-12-10:

| Time (UTC) | Action | Transaction |
|---|---|---|
| 12:39:03 | Grant v5: 0.05 USDC per order, 0.05 USDC total, 0.02 USDC fee in the same batch | [0x81f3172d...ca44c2](https://basescan.org/tx/0x81f3172dc6797bd9528c53b6150d066d55c6c18737fcc4704587373b27ca44c2) |
| 17:22:41 | Revoke | [0x7201300e...5216ae](https://basescan.org/tx/0x7201300e6a8efc2d6b408929f1363407b2d3b9db5459ace0caf5a8a2865216ae) |
| 17:57:56 | Grant v6: 0.02 USDC per order, 0.02 USDC total, 0.02 USDC fee in the same batch | [0xf9540713...fafb3c](https://basescan.org/tx/0xf95407137b5542bf85105492d7e9f7f43aca7daea109d5a09895a488eafafb3c) |

Totals from the chain up to 2026-12-10: 5 copy orders (4 BUY, 1 SELL), 0.029944 USDC copy volume, 6 grants, 4 revokes, 0.06 USDC in execution fees.

## Honest limits

- **The demo agent is ours.** The only copyable agent (ERC-8004 agent #1233431) is a demo agent operated by the Agentrail team. Other traders shown in the app are historical data only.
- **No outside users yet.** Every grant, fund and copy order so far came from one team operated wallet and one Smart Wallet.
- **Tiny caps.** Allocations are limited to 2 USDC in the app, and the tests used a few cents.
- **One token.** Only NVDAc on one Aerodrome Slipstream pool is supported by the deployed policy.
- **Beta.** The software has not been audited. Use only amounts you can afford to lose.
- **Not available in the US.** US persons may not use Agentrail.
- **Not investment advice.** Agentrail copies trades mechanically. Past trades of any agent say nothing about future results.

## Disclaimer

- **Beta software.** Agentrail is an unaudited beta. Use it at your own risk and only with amounts you can afford to lose.
- **Small caps by design.** Grants, allocations and orders are kept very small on purpose while the product is in beta.
- **Not investment advice.** Nothing in this app or repository is financial, investment or trading advice.
- **Not available in the US.** Users in the United States may not use Agentrail. Wallet and copy trading features are geo-gated by IP country.

## Build timeline

The Base Stocks Maxxing quest period runs from 2026-11-05 to 2026-12-12. Agentrail's onchain work began on 2026-12-02.

- **2026-11-19:** First commit in the development history.
- **2026-12-02:** Demo Smart Wallet deployed on Base Mainnet.
- **2026-12-03:** First grant and first copy BUY.
- **2026-12-04:** First copy SELL.
- **2026-12-10:** Three more copy BUYs, grant v5, a revoke and grant v6.

## Roadmap (v2)

1. Configurable caps with a new policy contract, without the current pilot limits.
2. More B20 stock tokens beyond NVDAc.
3. Live monitoring for every listed trader, not only the demo agent.
4. Usage based fees with refunds of unused prepaid orders, and gas sponsorship instead of executor ETH.
5. Selling NVDAc inside the app without withdrawing first.
6. Unrealized profit and loss with cost basis.
7. An order counter that scales beyond two orders per grant.

## Run locally

Requirements: Node.js 24 and npm.

```bash
npm ci
cp .env.example .env.local   # placeholders only, the defaults work for local read-only use
npm run dev                  # http://127.0.0.1:3000
```

Checks:

```bash
npm run typecheck
npm test
AGENTRAIL_DEPLOYMENT=local npm run build
```

Production builds refuse to start without an explicit `AGENTRAIL_DEPLOYMENT` value (`local` or `hosted`).

Local mode is read-only and uses the public Base RPC by default. Running the copy worker against Base Mainnet needs your own deployed policy, an executor key, a PostgreSQL database and explicit environment settings. Never commit `.env.local` or any key.

## Repository layout

- `app/`, `components/`: Next.js web app and API routes.
- `lib/copy-trading/`: grants, Smart Wallet requests, copy engine, monitor and executor checks.
- `lib/b20/`: B20 token catalog, trade classification and market checks.
- `contracts/`: the B20CopyPolicy contract and its build artifact.
- `scripts/copy-trading-worker.ts`: the copy worker entry point.
- `supabase/migrations/`: database schema.
- `tests/`: unit and integration tests.
- `docs/`: design notes for the policy, proof reports, x402 payments and wallet analytics.
