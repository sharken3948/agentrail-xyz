"""Trade evidence and report persistence remain separate from refresh checkpoints."""
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
from unittest.mock import patch
import unittest

from test_wallet_refresh_jobs import SCRIPTS, WALLET, TOKEN, header, seed
from wallet_baseline_analysis import abi_word

REPORT = run_path(SCRIPTS / "run-wallet-analysis.py")
OTHER = "0x" + "33" * 20
PEER = "0x" + "44" * 20
META = {"decimals": 8, "multiplier_wad": str(10**18)}
CATALOG = {TOKEN: "A", OTHER: "B"}
START = {**header(100), "timestamp_unix": 1_800_000_000}
END = {**header(200), "timestamp_unix": START["timestamp_unix"] + 604_800}
PLAN = {"opening": START, "target": END, "cutoff": START["timestamp_unix"]}
BALANCES = {"opening": {"values": {TOKEN: "0", OTHER: None}}, "closing": {"values": {TOKEN: "0", OTHER: "8"}},
            "metadata": {TOKEN: META, OTHER: META}}
REGISTRY = {"bindings": {"1": WALLET}}


def item(number, token, side, amount, settled):
    tx = "0x" + f"{number:02x}" * 32
    block = 100 + number
    sender, recipient = (PEER, WALLET) if side == "BUY" else (WALLET, PEER)
    raw = {"tx": tx, "block": block, "transaction_index": 0, "block_hash": header(block)["hash"],
           "log_index": 1, "token": token, "from": sender, "to": recipient, "raw": amount}
    trade = {"side": side, "stock_log_indices": [1], "b20_raw": amount, "usdc_raw": settled,
             "same_block_pool_proof": True}
    return {"tx": tx, "block": block, "tokens": [token], "status": side, "canonical_receipt": True,
            "raw": [raw], "classification": {token: trade}, "token": token, "usdc_raw": settled,
            "raw_quantity": amount, "bound_agent_ids": ["1"], "log_indices": [1]}


def index(items):
    return {"directions": {side: {"pages": [{"has_next": False}]} for side in ("fromAddress", "toAddress")},
            "records": [leg for trade in items for leg in trade["raw"]]}


class WalletAnalysisTests(unittest.TestCase):
    def test_trade_and_fifo_coverage_are_independent_per_token(self):
        entries = [
            item(1, TOKEN, "BUY", "10", "10"),
            item(2, OTHER, "SELL", "2", "6"),
            item(3, TOKEN, "SELL", "10", "14"),
        ]
        build = REPORT["make_report"]
        final = build(WALLET, PLAN, index(entries), REGISTRY, BALANCES, entries, CATALOG, finished=True)
        self.assertEqual((final["buys"], final["sells"], final["sales_with_basis"]), (1, 2, 1))
        self.assertEqual(final["volume_usdc_raw"], "30")
        self.assertEqual(final["realized_usdc_raw_exact"], "4")
        self.assertEqual(final["trades"][1]["realized_usdc_raw_exact"], None)
        self.assertEqual(final["trades"][2]["sale_unknown_basis_raw"], "0")
        self.assertEqual(final["positions"][1]["current_raw"], "8")
        self.assertEqual(final["positions"][1]["inventory_status"], "opening_unavailable")
        self.assertIsNone(final["positions"][1]["opening_raw"])
        self.assertFalse(final["checkpoint_advanced"])
        partial = build(WALLET, PLAN, index(entries), REGISTRY, BALANCES, entries[:1], CATALOG, finished=False)
        self.assertEqual(partial["buys"], 1)
        self.assertEqual(partial["coverage"]["candidates_processed"], 1)
        self.assertEqual(partial["coverage"]["inventory_reconciled"], 0)
        self.assertIsNone(partial["realized_usdc_raw_exact"])

    def test_direct_transfer_requires_matching_canonical_calldata(self):
        row = item(1, TOKEN, "BUY", "10", "10")["raw"][0]
        receipt = {"from": PEER, "to": TOKEN, "blockNumber": "0x65", "blockHash": row["block_hash"],
                   "transactionIndex": "0x0", "logs": []}
        envelope = {**receipt, "hash": row["tx"], "value": "0x0",
                    "input": "0xa9059cbb" + abi_word(WALLET) + abi_word(10)}
        direct = REPORT["direct_transfer"]
        self.assertTrue(direct(receipt, row, envelope))
        self.assertFalse(direct(receipt, row, {**envelope, "input": envelope["input"][:-1] + "b"}))
        self.assertFalse(direct(receipt, {**row, "raw": "0"}, envelope))

    def test_interrupted_report_resumes_slices_and_completed_duplicate_uses_no_rpc(self):
        entries = [item(1, TOKEN, "BUY", "10", "10"), item(2, TOKEN, "SELL", "10", "12")]
        data = {"catalog": {bytes.fromhex(TOKEN[2:])}, "versions": {"test": "version"}}
        opening = seed()
        calls = []
        crash = False

        class IO:
            request_cap = 147
            def anchors(self, base, tip, label):
                self.validate(base, tip)
                calls.append(label)
            def validate(self, base, tip):
                assert base == START and tip == END
            def reserve_candidates(self, count):
                calls.append(count)

        def verify(_, group, *_args):
            if crash:
                raise KeyboardInterrupt
            return [next(v for v in entries if v["tx"] == g[0]["tx"]) for g in group]

        run = REPORT["run_report"]
        actual_load = REPORT["rpc"].load
        overrides = {"CANDIDATE_SLICE": 1, "period": lambda *_: (START, END, {}, START["timestamp_unix"]),
                     "anchored_balances": lambda *_: BALANCES, "registry": lambda *_: REGISTRY,
                     "verify_candidates": verify}
        with TemporaryDirectory() as tmp, patch.dict(run.__globals__, overrides), patch.object(
                REPORT["rpc"], "collect_wallet", return_value=index(entries)), patch.object(
                REPORT["rpc"], "load", side_effect=lambda p: CATALOG if Path(p).name == "contracts-8453.json" else actual_load(p)):
            output = Path(tmp) / "reports"
            path = Path(tmp) / "job.sqlite"
            for steps, expected in [(1, "in_progress"), (1, "crash"), (1, "finished"), (5, "finished")]:
                store, _ = REPORT["open_meter"](path, opening)
                try:
                    crash = expected == "crash"
                    if crash:
                        with self.assertRaises(KeyboardInterrupt):
                            run(IO(), store, opening, data, END["block"], steps, output)
                        published = actual_load(output / WALLET / "latest.json")
                        self.assertEqual(published["stage_status"], "in_progress")
                        continue
                    result = run(IO(), store, opening, data, END["block"], steps, output)
                    self.assertEqual(result["stage_status"], expected)
                    self.assertFalse(result["checkpoint_advanced"])
                    self.assertEqual(store.current(WALLET)["state"]["header"]["block"], 100)
                finally:
                    store.db.close()
        self.assertEqual(calls, ["before-report-stage", 1, "after-report-stage",
                                 "before-report-stage", 1, "before-report-stage", 1, "after-report-stage"])
