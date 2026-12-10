"""Verify registry subdivisions and resumable slices without network calls."""
from pathlib import Path
import tempfile
import unittest

from test_wallet_refresh_jobs import FixtureIO, LIMITS, TOKEN, WALLET, empty, seed

from wallet_baseline_analysis import REGISTRY
from wallet_refresh_capacity import read_registry
from wallet_refresh_jobs import JobStore, run_job


class CapacityStore(JobStore):
    unit_size = 9_000


def topics(_ids):
    return [("wallet_events", "metadata", ["metadata"]), ("nft_transfers", "transfer", ["transfer"]),
            ("upgrades", "upgrade", ["upgrade"])]


class RegistryIO:
    def __init__(self, throttle=False):
        self.throttle = throttle
        self.calls = 0

    def batch(self, provider, calls, optional=False):
        assert provider == "publicnode" and optional
        rows = []
        for _, method, [query] in calls:
            assert method == "eth_getLogs" and query["address"] == REGISTRY
            self.calls += 1
            lo, hi = int(query["fromBlock"], 16), int(query["toBlock"], 16)
            error = None
            if self.throttle:
                error = {"code": "HTTP_429", "message": "Block range quota"}
            elif hi - lo + 1 > 5_000:
                error = {"code": -32602, "message": "Requested block range exceeds maximum"}
            rows.append({"id": self.calls, "error": error, "result": None if error else []})
        return rows


class CapacityTests(unittest.TestCase):
    def test_explicit_range_limit_splits_each_filter_without_gaps(self):
        io = RegistryIO()
        events = read_registry(io, "publicnode", 1, 9_000, [1], topics=topics)
        self.assertEqual(io.calls, 9)
        self.assertTrue(events["complete"])
        for field, *_ in topics([1]):
            self.assertEqual([(r["from_block"], r["through_block"]) for r in events["ranges"] if r["filter"] == field],
                             [(1, 4_500), (4_501, 9_000)])

    def test_rate_limit_does_not_split_or_certify_registry(self):
        io = RegistryIO(throttle=True)
        with self.assertRaisesRegex(ValueError, "HTTP_429"):
            read_registry(io, "publicnode", 1, 9_000, [1], topics=topics)
        self.assertEqual(io.calls, 3)

    def test_reopen_between_completed_units_retains_only_private_progress(self):
        base = 100
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "scratch.sqlite"
            store = CapacityStore(path)
            store.seed(seed(wallet=WALLET, block=base, balances={TOKEN: "100"}))
            job = store.create_job(WALLET, 18_000, LIMITS)
            job_id = job["id"]
            stage = run_job(store, job_id, FixtureIO(limit=20_000), empty, max_units=1)
            self.assertEqual(stage["status"], "running")
            self.assertEqual(stage["latest_verified"]["block"], 9_100)
            self.assertEqual(stage["requested_header"]["block"], 18_100)
            store.db.close()

            store = CapacityStore(path)
            try:
                stage = run_job(store, job_id, FixtureIO(limit=20_000), empty, max_units=1)
                self.assertEqual(stage["status"], "complete")
                self.assertEqual(stage["latest_verified"], stage["requested_header"])
                self.assertEqual([(b["from_block"], b["through_block"]) for b in stage["batches"]],
                                 [(101, 9_100), (9_101, 18_100)])
                self.assertEqual(store.current(WALLET)["state"]["inventory"][TOKEN]["lots"][0]["basis"], None)
            finally:
                store.db.close()
