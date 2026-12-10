# Per-quote recipient custody

Agentrail derives a Base USDC recipient from the operator's dedicated hardened-branch xpub and a random 128-bit quote ID. It reads five unsigned big-endian indices of widths 4, 31, 31, 31 and 31. Each child step is non-hardened and must return the requested index. The Ethereum address uses the last 20 bytes of Keccak-256 of the uncompressed public key coordinates. Phase 18 checks a published BIP-32 public child vector, the first and last quote bits, the boundary between low words and the all-ones input. All Phase 18 custody tests use public material. [BIP-32 test vectors and security](https://github.com/bitcoin/bips/blob/master/bip-0032.mediawiki#test-vectors)

## Custody requirements

- Use a dedicated hardened settlement branch with an offline signer, reviewed backups and independent access controls. The app accepts only the extended public key. Verify the full parent path, signer support for the five additional indices and the published address before configuring it. A syntactically valid xpub can belong to someone else. Check control and restore in an isolated custody environment before issuing payable quotes.
- Protect the xpub as sensitive configuration. It exposes address derivation for known paths. Disclosure of a non-hardened descendant private key together with the xpub can compromise the branch. Keep descendant private material inside the approved signer. Record who can rotate the active branch and archive historical branches securely. [BIP-32 security implications](https://github.com/bitcoin/bips/blob/master/bip-0032.mediawiki#security)
- Before any live checkout, require a durable, backed-up recipient inventory. Record the derivation version, branch identifier and fingerprint, quote ID, child path, address, chain and asset, and the authorized settlement reference when available. Keep outstanding and retired branches watchable. Restore the inventory and derive sample addresses independently as part of every backup drill.

## Stranded-funds risks

Quote paths are sparse and random. A conventional wallet gap-limit scan cannot recreate the inventory. Unpaid quotes expire from the present ledger, so a late direct transfer to an expired quote can escape discovery if the recipient was never inventoried. The durable attempted-payment ledger covers attempted settlements. A separate issued-address inventory is a release requirement. A wrong branch, missing backup, unsupported signer path, or key rotation that drops historical material can leave a valid recipient without an available signer. Payments on another chain or using a different token require separate review. Small deposits in distinct EOAs may be uneconomic to move after Base gas and operator overhead. [Circle USDC addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses)

## Future sweep procedure

1. Obtain separate approval for the custody operation and use an isolated test environment first. Freeze new quotes during the initial rehearsal. Use two authorized operators for custody access and destination approval.
2. Restore the xpub, signer and recipient inventory independently. Compare quote paths and resulting addresses with the retained settlement records. Confirm app-derived and signer-derived public addresses on representative archived, leading-zero and maximum-index paths.
3. Start with a read-only candidate manifest. Require Base chain ID 8453, Circle's native Base USDC contract, a pinned finalized block and matching balances from independent readers. Separate confirmed payments from unsolicited, ambiguous or wrong-asset balances. Leave ambiguous records with the settlement recovery operator.
4. Simulate proposed consolidation in a separately authorized environment. Review the exact token, source, treasury destination, amount, fee estimates and net economics for each address. Confirm the signer supports the required path, the Base ETH gas plan is bounded, and no export or online storage of child signing keys is needed. Leave uneconomic balances on the watch list.
5. Any future broadcast needs separate explicit approval and the custody operator's process. Reconcile the finalized receipt and resulting balances against the approved manifest before processing another batch. Pause on a mismatch or unknown result. Retain historical watch access and the incident record.

Phase 18 contains no sweep implementation or transaction execution. The WSL validation requires no settlement xpub or signing credential. [Settlement recovery](x402-recovery.md)
