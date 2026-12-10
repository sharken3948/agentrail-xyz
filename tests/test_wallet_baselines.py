"""Standard-library fixture tests. Run with python3 -m unittest discover -s tests -p test_wallet_baselines.py."""
import copy
from fractions import Fraction
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from wallet_baseline_analysis import (  # noqa: E402
    SWAP, TRANSFER, USDC, ZERO, abi_word, acquire, advance_checkpoint, binding_at_position,
    classify_settlement, consume, display_shares_raw,
)

WALLET = "0x" + "11" * 20
POOL = "0x" + "22" * 20
B20 = "0x" + "b2" * 20
BLOCK_HASH = "0x" + "aa" * 32
NEXT_HASH = "0x" + "bb" * 32
TX = "0x" + "cc" * 32


def receipt_fixture():
    shared = {"blockHash": BLOCK_HASH, "blockNumber": "0x64", "transactionIndex": "0x2"}
    envelope = {**shared, "hash": TX, "from": WALLET, "to": POOL, "value": "0x0"}
    data = "0x" + abi_word(17) + abi_word(2**256 - 10) + "0" * 192
    logs = [
        {"address": USDC, "topics": [TRANSFER, "0x" + abi_word(WALLET), "0x" + abi_word(POOL)],
         "data": "0x" + abi_word(17), "logIndex": "0x4"},
        {"address": B20, "topics": [TRANSFER, "0x" + abi_word(POOL), "0x" + abi_word(WALLET)],
         "data": "0x" + abi_word(10), "logIndex": "0x5"},
        {"address": POOL, "topics": [SWAP, "0x" + abi_word(WALLET), "0x" + abi_word(WALLET)],
         "data": data, "logIndex": "0x6"},
    ]
    receipt = {**shared, "transactionHash": TX, "from": WALLET, "to": POOL, "status": "0x1", "logs": logs}
    return receipt, envelope


class WalletBaselineTests(unittest.TestCase):
    def setUp(self):
        self.state = {"checkpoint": {"through": 100, "hash": BLOCK_HASH}, "revision": 1,
                      "last_observed": {"block": 98}, "catalog_sha256": "catalog", "inventory": {"basis": None}}
        self.empty = {"from": 101, "through": 106, "previous_hash": BLOCK_HASH, "hash": NEXT_HASH,
                      "catalog_sha256": "catalog", "coverage_complete": True,
                      "new_transactions": 0, "last_observed": None}

    def test_complete_empty_scan_advances_coverage_only(self):
        after = advance_checkpoint(self.state, self.empty)
        self.assertEqual(after["checkpoint"], {"through": 106, "hash": NEXT_HASH})
        self.assertEqual(after["last_observed"], self.state["last_observed"])
        self.assertEqual(after["inventory"], self.state["inventory"])
        self.assertEqual(self.state["checkpoint"]["through"], 100)

    def test_partial_or_wrong_base_scan_rejected(self):
        for change in [{"coverage_complete": False}, {"from": 102}, {"previous_hash": NEXT_HASH},
                       {"catalog_sha256": "other"}]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                advance_checkpoint(self.state, {**self.empty, **change})

    def test_exact_duplicate_noops_and_conflicting_retry_fails(self):
        after = advance_checkpoint(self.state, self.empty)
        self.assertIs(advance_checkpoint(after, copy.deepcopy(self.empty)), after)
        with self.assertRaises(ValueError):
            advance_checkpoint(after, {**self.empty, "hash": BLOCK_HASH})

    def test_same_block_binding_uses_position_and_clears_on_transfer(self):
        changes = [((4, 13), POOL), ((3, 11), ZERO)]
        self.assertEqual(binding_at_position(WALLET, changes, (3, 10), True), WALLET)
        self.assertEqual(binding_at_position(WALLET, changes, (3, 12), True), ZERO)
        self.assertEqual(binding_at_position(WALLET, changes, (4, 14), True), POOL)
        self.assertIsNone(binding_at_position(WALLET, changes, (3, 11), True))
        self.assertIsNone(binding_at_position(WALLET, changes, (4, 14), False))
        self.assertIsNone(binding_at_position(WALLET, [*changes, changes[0]], (4, 14), True))

    def test_multiplier_changes_display_quantity_without_changing_raw_fifo(self):
        lots = []
        acquire(lots, {"block": 99}, 11, Fraction(7))
        new_raw = display_shares_raw(11, 15 * 10**17)
        self.assertEqual(new_raw, 16)
        self.assertEqual(display_shares_raw(11, 10**18), 11)
        self.assertEqual(lots[0]["raw"], 11)
        self.assertEqual(lots[0]["basis"], 7)

    def test_fifo_preserves_unknown_basis_and_exact_fraction_across_resume(self):
        lots = []
        acquire(lots, {"opening_through_block": 90}, 3, None)
        acquire(lots, {"block": 91}, 7, Fraction(11))
        known, unknown, unmatched, _ = consume(lots, 5)
        self.assertEqual((known, unknown, unmatched), (Fraction(22, 7), 3, 0))
        self.assertEqual(lots, [{"source": {"block": 91}, "raw": 5, "basis": Fraction(55, 7)}])
        known, unknown, unmatched, _ = consume(lots, 7)
        self.assertEqual((known, unknown, unmatched), (Fraction(55, 7), 0, 2))

    def test_classifies_raw_settlement_and_rejects_missing_exact_pool_evidence(self):
        receipt, envelope = receipt_fixture()
        pools = {POOL: (USDC, B20, BLOCK_HASH)}
        result = classify_settlement(WALLET, B20, receipt, envelope, {5}, pools)
        self.assertEqual((result["side"], result["b20_raw"], result["usdc_raw"]), ("BUY", "10", "17"))
        pools = {POOL: (USDC, B20, NEXT_HASH)}
        self.assertIsNone(classify_settlement(WALLET, B20, receipt, envelope, {5}, pools)["side"])
        self.assertFalse(classify_settlement(WALLET, B20, receipt, envelope, {5}, pools,
                                             exact_pool_block=False)["same_block_pool_proof"])

    def test_rejects_duplicate_receipt_logs_missing_binding_and_tampered_settlement(self):
        receipt, envelope = receipt_fixture()
        pools = {POOL: (USDC, B20, BLOCK_HASH)}
        self.assertIsNone(classify_settlement(WALLET, B20, receipt, envelope, set(), pools)["side"])
        duplicate = {**receipt, "logs": [*receipt["logs"], receipt["logs"][1]]}
        self.assertIsNone(classify_settlement(WALLET, B20, duplicate, envelope, {5}, pools)["side"])
        receipt["logs"][0]["data"] = "0x" + abi_word(18)
        self.assertIsNone(classify_settlement(WALLET, B20, receipt, envelope, {5}, pools)["side"])


if __name__ == "__main__":
    unittest.main()
