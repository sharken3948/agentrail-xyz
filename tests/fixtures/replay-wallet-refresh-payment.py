"""Offline archived BUY/SELL sample. The scheduler opening anchor is synthetic."""
import json
from collections import defaultdict
from pathlib import Path
from runpy import run_path
import sys

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))
from wallet_refresh_engine import account
from wallet_baseline_analysis import require

WALLET = "0xb7ee3ec90520b34099e9b015640a97180c339772"
ASSET = "0xb200000000000000000000f720c26062bc3067da"
LO, HI = 56537971, 56538052


def replay():
    engine = run_path(SCRIPTS / "run-wallet-refresh.py")
    baseline = run_path(SCRIPTS / "build-wallet-baselines.py")
    data, rpc = engine["DATA"], engine["rpc"]
    trade_dir = data / "trading-performance"
    expansion = trade_dir / "expansion-2026-11-28"
    bindings = data / "agent-b20"
    records = {}
    for prefix, path in (("binding", bindings / "verification_rpc_evidence.jsonl"),
                         ("pilot", trade_dir / "settlement_rpc_evidence.jsonl"),
                         ("expansion", expansion / "settlement_rpc_evidence.jsonl")):
        records.update({prefix + ":" + row["id"]: row for row in rpc.jsonl(path)})
    selected = [row for row in baseline["csv_rows"](expansion / "verified_trades.csv")
                if row["wallet"] == WALLET and LO <= int(row["block"]) <= HI]
    transactions = {row["transaction_hash"] for row in selected}
    positions, receipts, ids = defaultdict(set), {}, set()
    for row in baseline["csv_rows"](bindings / "historically_verified_bindings.csv"):
        tx = row["transaction_hash"]
        if row["wallet"] == WALLET and tx in transactions:
            positions[WALLET, tx].add(int(row["log_index"]))
            ids.add(row["agent_id"])
            receipts[tx] = next(key for key in row["rpc_evidence_ids"].split(";")
                                if records["binding:" + key]["method"] == "eth_getTransactionReceipt")
    proofs = baseline["replay_trades"](selected, positions, receipts, records, rpc.load(expansion / "pool_provenance.json"))
    require([proof["replayed"]["side"] for proof in proofs] == ["BUY", "SELL"] and
            all(proof["parity"] and proof["replayed"]["same_block_pool_proof"] for proof in proofs),
            "Archived exact-block settlement fixture changed")
    balances = next(row for row in rpc.jsonl(expansion / "wallet_token_inventory.jsonl")
                    if row["wallet"] == WALLET and row["token"] == ASSET)
    closing = next(item for item in balances["balance_and_multiplier_evidence"] if item["block"] == HI)
    require(balances["opening_balance_raw"] == 0 and balances["first_wallet_transfer_block"] == LO and
            closing["balance_raw"] == 0 and balances["balance_reconciled"], "Archived inventory anchors changed")
    raw = []
    for row in rpc.jsonl(trade_dir / "local_b20_wallet_inventory_flows.jsonl"):
        if LO <= row["block"] <= HI and WALLET in (row["src"], row["dst"]):
            require(row["transaction_hash"] in transactions and row["token"] == ASSET, "Unexpected fixture movement")
            value = records["binding:" + receipts[row["transaction_hash"]]]["result"]
            raw.append({"tx": row["transaction_hash"], "block": row["block"], "log_index": row["index"],
                        "token": ASSET, "from": row["src"], "to": row["dst"], "raw": str(row["raw"]),
                        "block_hash": value["blockHash"], "transaction_index": int(value["transactionIndex"], 16)})
    require(len(raw) == 2, "Expected two archived catalog movements")
    inventory, movements = account(WALLET, {}, raw, {r["tx"]: {ASSET: r["replayed"]} for r in proofs},
                                   {ASSET: str(closing["balance_raw"])}, {})
    require([row["side"] for row in movements] == ["BUY", "SELL"] and not inventory, "FIFO fixture changed")
    exact = movements[1]["realized_usdc_raw_exact"]
    require(exact == "-1578999", "Expected archived realized loss")
    state = {"wallet": WALLET, "header": {"block": LO - 1, "hash": "0x" + "ce" * 32},
             "bindings": {a: WALLET for a in sorted(ids)}, "inventory": {},
             "versions": {"catalog_sha256": rpc.digest(data / "b20/contracts-8453.json"),
                          "classifier_sha256": rpc.digest(SCRIPTS / "wallet_baseline_analysis.py")}}
    target = {"block": HI, "hash": raw[-1]["block_hash"]}
    return {"mode": "historical-offline-fixture", "checkpoint": state, "target": target,
            "totals": {"buys": 1, "sells": 1, "pricedSales": 1, "realizedRaw": exact,
                       "volumeRaw": str(sum(int(row["settled_usdc_raw"]) for row in movements))},
            "trades": [{"transaction": row["tx"], "block": row["block"], "side": row["side"]} for row in movements]}


if __name__ == "__main__":
    print(json.dumps(replay(), indent=2))
