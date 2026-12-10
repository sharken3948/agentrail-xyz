"""Check the web payment test's fixture against preserved receipts and FIFO."""
import json
from pathlib import Path
from runpy import run_path
import unittest

FIXTURES = Path(__file__).resolve().parent / "fixtures"


class PaymentFixtureTests(unittest.TestCase):
    def test_web_fixture_still_replays_archived_trades(self):
        replay = run_path(FIXTURES / "replay-wallet-refresh-payment.py")["replay"]
        expected = json.loads((FIXTURES / "wallet-refresh-paid-history.json").read_text())
        self.assertEqual(replay(), expected)
