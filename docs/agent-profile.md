# Agent Profile and evidence indicators

Open **Agent Registry → Open a wallet profile**, or go to `/agents/profile`. A Base wallet is sufficient. Choose a finalized-history scan or a reviewed historical sample to see verified B20 trade counts, receipt coverage, the unclassified ratio, observed trading blocks, supporting receipts, and the Phase 10 performance and risk report. A wallet with trading evidence can remain unverified and have no identity claim.

| Profile section | Evidence |
| --- | --- |
| Wallet control | A timestamped proof that an EIP-191 signature recovered the profile address or a Base contract accepted an ERC-1271 signature at a canonical finalized block. Contract proof depends on the contract's validation policy, which can change or be permissive. |
| User-provided claim | A wallet-authorized public name, description, and optional ERC-8004 ID. The content is self-described. |
| ERC-8004 | The existing Base identity registry lookup reports NFT owner, optional registered wallet, and read block. A match requires `getAgentWallet` to equal the profile wallet. An NFT owner alone cannot establish the association. Agent URIs are never fetched by the profile. |
| Trading and risk | Individual evidence indicators describe observed data and its limitations. Provider log completeness is unknown. Reviewed samples have no population coverage. The existing Phase 10 history gate controls realized PnL. |
| Execution autonomy | Unverified. A signature, registry match, and trade proof each answer a separate question from autonomous execution. |

## Local signing protocol

1. Open the app at `http://localhost:3000` or `http://127.0.0.1:3000`. Set the server-only `AGENTRAIL_ORIGIN` to the exact origin when using another local port or an HTTPS origin. The profile remains readable on other hosts.
2. Select the profile address and Base Mainnet in an EIP-1193 browser wallet. Choose **Verify wallet** or provide a claim and choose **Sign and publish claim**. The wallet uses `personal_sign`.
3. The same-origin POST route issues a server-constructed EIP-4361 message for chain ID 8453. It binds the wallet, exact domain and URI, action, a random nonce, and five-minute expiry. The claim action also binds a hash of the normalized claim fields. A separate random redemption token stays in the current browser operation.
4. Verification requires the token and a signature over the exact stored message. The route takes the token out of service before awaiting any cryptography or storage work, including on failed proof. It rejects wrong origins, expired or spent tokens, substituted messages, and conflicting same-wallet writes. The browser checks the active chain and address. Ordinary wallet-key signatures verify locally. Contract signatures use read-only Base calls, disable off-chain lookups, and require ERC-1271's magic value.
5. A successful publish writes the wallet evidence and claim atomically to the ignored `.agentrail/agent-profiles/` directory. An ownership-only check retains any previously signed claim. Profiles are partitioned by origin. The store contains the proof type and timestamp, the Base block for ERC-1271, and the optional claim. Signature bytes, challenge contents, and redemption tokens are ephemeral.

Hosted mode uses shared PostgreSQL storage and requires the matching pilot capability for signing and publication. See the [database setup guide](database.md).

In local mode, challenges, issuance throttling, and verification concurrency are process-local. A restart invalidates outstanding challenges. The local profile store needs a trusted writable filesystem, and the intended local setup uses one Node process. Control proofs are historical records and grant no ongoing session or privileges. Hosted limits and challenges use the shared database. Hosted signing and publication remain rollout-gated.

The versioned `AgentProfile` and `ProfileTradingEvidence` types in `lib/identity/profile.ts` are JSON-compatible and reusable by future integrations. This phase adds neither an aggregate score nor paid or external integration routes.
