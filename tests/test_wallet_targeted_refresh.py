"""Wallet-scoped discovery, receipt parity, and atomic performance publication."""
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
import unittest

from test_wallet_baselines import B20, BLOCK_HASH, POOL, TX, WALLET, receipt_fixture
from test_wallet_refresh_jobs import FixtureIO, FixturePages, LIMITS, header, seed

REFRESH = run_path(Path(__file__).resolve().parents[1] / "scripts/run-wallet-targeted-refresh.py")
CATALOG = {bytes.fromhex(B20[2:])}
INDEXED = {"tx": TX, "log_index": 5, "block": 100, "token": B20, "from": POOL, "to": WALLET, "raw": "10"}
ROW = {**INDEXED, "decimals": 8, "timestamp": "2026-11-28T00:00:00Z"}


class WalletTargetedTests(unittest.TestCase):
    def test_wallet_filters_pagination_and_identical_duplicates(self):
        self_transfer = {**ROW, "log_index": 8, "from": WALLET}
        rows = [ROW, ROW, self_transfer]

        class ScopedPages(FixturePages):
            def rpc(self, provider, label, method, params):
                query = params[0]
                assert provider == "alchemy" and method == "alchemy_getAssetTransfers"
                assert (query.get("fromAddress"), query.get("toAddress")) in ((WALLET, None), (None, WALLET))
                assert query["contractAddresses"] == [B20]
                assert query["fromBlock"] == query["toBlock"] == "0x64"
                return super().rpc(provider, label, method, params)

        discovery = REFRESH["rpc"].collect_wallet(ScopedPages(WALLET, rows), "test", WALLET, 100, 100,
                                                   CATALOG, 1, deduplicate=True)
        self.assertEqual([r["log_index"] for r in discovery["records"]], [5, 8])
        self.assertEqual(discovery["cross_direction_duplicates"], 1)
        self.assertEqual(len(discovery["directions"]["toAddress"]["pages"]), 4)
        with self.assertRaisesRegex(ValueError, "conflicting transfer"):
            REFRESH["rpc"].collect_wallet(ScopedPages(WALLET, [ROW, {**ROW, "raw": "11"}]),
                                         "test", WALLET, 100, 100, CATALOG, 1, deduplicate=True)

    def test_repeated_cursor_and_unfinished_pages_never_return_partial_results(self):
        class RepeatedCursor(FixturePages):
            def rpc(self, provider, label, method, params):
                row = super().rpc(provider, label, method, params)
                if "pageKey" in row["result"]:
                    row["result"]["pageKey"] = "1"
                return row

        collect = REFRESH["rpc"].collect_wallet
        with self.assertRaisesRegex(ValueError, "repeated nonterminal cursor"):
            collect(RepeatedCursor(WALLET, [ROW, ROW]), "test", WALLET, 100, 100, CATALOG, 1, deduplicate=True)
        with self.assertRaisesRegex(ValueError, "terminal page"):
            collect(FixturePages(WALLET, [ROW]), "test", WALLET, 100, 100, CATALOG, 1, max_pages=1)

    def test_receipt_checks_each_discovered_transaction_for_missing_wallet_logs(self):
        receipt, _ = receipt_fixture()
        for log in receipt["logs"]:
            log.update({key: receipt[key] for key in ("blockNumber", "blockHash", "transactionIndex", "transactionHash")})

        class ReceiptIO:
            def header(self, provider, label, height):
                return {"block": height, "hash": BLOCK_HASH}

            def rpc(self, provider, label, method, params):
                return {"result": receipt}

        canonical = REFRESH["canonical_receipt_rows"]
        self.assertEqual(canonical(ReceiptIO(), [INDEXED], WALLET, CATALOG)[0]["transaction_index"], 2)
        receipt["logs"].append({**receipt["logs"][1], "logIndex": "0x7"})
        with self.assertRaisesRegex(ValueError, "disagree inside receipt"):
            canonical(ReceiptIO(), [INDEXED], WALLET, CATALOG)

    def test_performance_uses_exact_fifo_pnl_and_block_pinned_marks(self):
        target = header(447)
        positions = {
            B20: {"balance_raw": "10", "lots": [{"basis": "17"}]},
            POOL: {"balance_raw": "2", "lots": [{"basis": None}]},
        }
        trades = [{"side": "BUY"}, {"side": "SELL", "realized_usdc_raw_exact": "7/3"},
                  {"side": "SELL", "realized_usdc_raw_exact": None}, {"side": None}]
        marks = {B20: {"block_hash": target["hash"], "evidence": "verified quote",
                       "usdc_raw_per_token_raw": "2"}}
        calculate = REFRESH["performance_for"]
        output = calculate(seed(WALLET), trades, positions, target, marks)
        self.assertEqual((output["buys"], output["sells"], output["priced_sales"],
                          output["sales_missing_basis"]), (1, 2, 1, 1))
        self.assertEqual(output["realized_usdc_raw_exact"], "7/3")
        self.assertEqual(output["unrealized_usdc_raw_exact"], "3")
        self.assertEqual(output["positions"][POOL]["unrealized_status"], "cost_basis_incomplete")
        self.assertEqual(output["unrealized_status"], "verified_position_subset")
        later = calculate({"header": target, "performance": output}, [], positions, header(448), marks)
        self.assertEqual(later["realized_usdc_raw_exact"], "7/3")
        self.assertIsNone(later["unrealized_usdc_raw_exact"])
        self.assertEqual(later["positions"][B20]["unrealized_status"], "price_unavailable")

    def test_long_unit_publishes_performance_and_checkpoint_together_after_retry(self):
        with TemporaryDirectory() as tmp:
            store = REFRESH["TargetedStore"](Path(tmp) / "state.sqlite")
            try:
                store.seed(seed(WALLET))
                job_id = store.create_job(WALLET, 347, LIMITS)["id"]

                def reject(state, target):
                    raise ValueError("Raw balance does not reconcile")

                run_job = REFRESH["run_job"]
                attempt = run_job(store, job_id, FixtureIO(), reject)
                self.assertEqual(attempt["latest_verified"], header(100))
                self.assertEqual(attempt["status"], "retryable")
                self.assertNotIn("performance", store.current(WALLET)["state"])

                def accept(state, target):
                    performance = REFRESH["performance_for"](state, [], {}, target)
                    result = REFRESH["unit"].empty_result(state, target, {"fixture_only": True})
                    return {**state, "header": target, "performance": performance}, {**result, "performance": performance}

                report = run_job(store, job_id, FixtureIO(), accept)
                self.assertEqual(report["status"], "complete")
                self.assertEqual(len(report["batches"]), 1)
                current = store.current(WALLET)["state"]
                self.assertEqual(current["header"], header(447))
                self.assertEqual(current["performance"], report["batches"][0]["performance"])
            finally:
                store.db.close()


if __name__ == "__main__":
    unittest.main()
