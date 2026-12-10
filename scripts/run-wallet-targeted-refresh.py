"""Refresh one eligible Base wallet from its latest verified local checkpoint."""
import argparse
import fcntl
from fractions import Fraction
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import re
import sqlite3
import sys
import time

from wallet_baseline_analysis import TRANSFER, ZERO, require, transfer
from wallet_refresh_engine import CheckpointMismatch, account
from wallet_refresh_jobs import JobStore, run_job

spec = spec_from_file_location("wallet_job_driver", Path(__file__).with_name("run-wallet-refresh-job.py"))
driver = module_from_spec(spec)
spec.loader.exec_module(driver)
unit, rpc = driver.unit, driver.rpc
OUT = unit.DATA / "wallet-refresh-phase3d"
MAX_BLOCKS = 500
RPC_CAP = 148  # Leave room for documentation lookup within the phase's 150-request ceiling.
LIMITS = {**driver.DEFAULT_LIMITS, "requests": RPC_CAP}
SOURCE = "phase3d-wallet-targeted"


class TargetedStore(JobStore):
    unit_size = MAX_BLOCKS
    source = SOURCE


class TargetedIO(driver.IO):
    output = OUT
    request_cap = RPC_CAP

    def finalized(self):
        primary = super().finalized()
        peer = self.header("publicnode", "peer-finalized", "finalized")
        return min((primary, peer), key=lambda header: header["block"])


def open_store(folder=OUT):
    target = folder / "state.sqlite"
    if not target.exists():
        prior = rpc.verified_phase("wallet-refresh-phase3c") / "state.sqlite"
        source = sqlite3.connect(prior.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)
        temporary = folder / ".import.sqlite"
        dest = sqlite3.connect(temporary)
        try:
            source.backup(dest)
        finally:
            dest.close()
            source.close()
        temporary.replace(target)
    return TargetedStore(target)


def canonical_receipt_rows(live, indexed, wallet, catalog):
    """Require exact wallet/catalog parity inside every discovered transaction."""
    transactions = {}
    for row in indexed:
        transactions.setdefault(row["tx"], []).append(row)
    canonical = []
    for tx, expected in transactions.items():
        header = live.header("alchemy", "receipt-block", expected[0]["block"])
        receipt = live.rpc("alchemy", "receipt", "eth_getTransactionReceipt", [tx])["result"]
        block, tx_index = int(receipt["blockNumber"], 16), int(receipt["transactionIndex"], 16)
        require(block == header["block"] and receipt["transactionHash"] == tx and receipt["status"] == "0x1",
                "Receipt identity or status mismatch")
        if receipt["blockHash"] != header["hash"]:
            raise CheckpointMismatch("Candidate receipt disagrees with its canonical header")
        actual = []
        positions = set()
        for log in receipt["logs"]:
            if bytes.fromhex(log["address"][2:]) not in catalog or log["topics"][:1] != [TRANSFER]:
                continue
            leg = transfer(log)
            require(leg is not None and not log.get("removed") and
                    all(log[key] == receipt[key] for key in
                        ("blockNumber", "blockHash", "transactionHash", "transactionIndex")),
                    "Malformed catalog transfer in candidate receipt")
            token, sender, recipient, raw, index = leg
            require(index not in positions, "Duplicate catalog log position in receipt")
            positions.add(index)
            if wallet in (sender, recipient):
                actual.append({"tx": tx, "log_index": index, "block": block, "token": token,
                               "from": sender, "to": recipient, "raw": str(raw),
                               "block_hash": header["hash"], "transaction_index": tx_index})
        require(rpc.comparable(actual) == expected, "Indexed and canonical wallet transfers disagree inside receipt")
        canonical.extend(actual)
    return sorted(canonical, key=lambda row: (row["block"], row["transaction_index"], row["log_index"]))


def performance_for(previous, transfers, inventory, target, marks=None):
    """Accumulate exact USDC atomic units. Marks are trusted, block-pinned raw-unit prices."""
    prior = previous.get("performance", {})
    realized = Fraction(prior.get("realized_usdc_raw_exact") or "0")
    counts = {key: prior.get(key, 0) for key in ("buys", "sells", "priced_sales", "sales_missing_basis")}
    for movement in transfers:
        if movement["side"] == "BUY":
            counts["buys"] += 1
        elif movement["side"] == "SELL":
            counts["sells"] += 1
            profit = movement["realized_usdc_raw_exact"]
            if profit is None:
                counts["sales_missing_basis"] += 1
            else:
                counts["priced_sales"] += 1
                realized += Fraction(profit)

    marks = marks or {}
    positions = {}
    for token, position in inventory.items():
        complete = all(lot["basis"] is not None for lot in position["lots"])
        basis = sum(Fraction(lot["basis"]) for lot in position["lots"]) if complete else None
        pnl, evidence = None, None
        status = "price_unavailable" if complete else "cost_basis_incomplete"
        mark = marks.get(token)
        if complete and mark and mark["block_hash"] == target["hash"] and mark["evidence"]:
            price = Fraction(mark["usdc_raw_per_token_raw"])
            require(price > 0, "Invalid verified price mark")
            pnl = price * int(position["balance_raw"]) - basis
            evidence = mark["evidence"]
            status = "verified_mark"
        positions[token] = {"balance_raw": position["balance_raw"],
                            "cost_basis_usdc_raw_exact": str(basis) if complete else None,
                            "unrealized_usdc_raw_exact": str(pnl) if pnl is not None else None,
                            "unrealized_status": status, "price_evidence": evidence}
    priced = [Fraction(p["unrealized_usdc_raw_exact"]) for p in positions.values()
              if p["unrealized_usdc_raw_exact"] is not None]
    return {**counts, "from_block": prior.get("from_block", previous["header"]["block"] + 1),
            "through_block": target["block"], "target_hash": target["hash"],
            "scope": "wallet_indexed_forward_verified_settlements_before_network_fees",
            "realized_usdc_raw_exact": str(realized) if counts["priced_sales"] else None,
            "realized_status": "verified_fifo_subset" if counts["priced_sales"] else
            "cost_basis_incomplete" if counts["sales_missing_basis"] else "no_verified_sales",
            "positions": positions, "marked_positions": len(priced),
            "unrealized_usdc_raw_exact": str(sum(priced)) if priced else None,
            "unrealized_status": "verified_all_positions" if priced and len(priced) == len(positions) else
            "verified_position_subset" if priced else "unavailable" if positions else "no_open_positions"}


def analyze_interval(live, state, target, data, *, page_size=16, balance_tokens=None,
                     max_blocks=MAX_BLOCKS, registry_reader=None, batch_index=False):
    base, wallet = state["header"], state["wallet"]
    lo, hi = base["block"] + 1, target["block"]
    require(1 <= hi - lo + 1 <= max_blocks, "Wallet interval exceeds block limit")
    require(state["versions"] == data["versions"], "Checkpoint catalog or classifier changed")
    live.fresh_interval()
    before = live.anchors(base, target, "before")
    live.prefetch_identity(target, data["registry_trust"])
    fingerprint = unit.registry_identity(live, target, data["registry_trust"])

    def check_capacity(logs, candidates):
        live.check_capacity(logs, candidates, driver.MAX_UNIT_LOGS, driver.MAX_UNIT_RECEIPTS)

    indexed = rpc.collect_wallet(live, "wallet-index", wallet, lo, hi, data["catalog"], page_size,
                                 max_pages=RPC_CAP, deduplicate=True, check_capacity=check_capacity, batch_start=batch_index)
    indexed_rows = indexed["records"]
    candidates = len({row["tx"] for row in indexed_rows})

    opening = {int(agent): value for agent, value in state["bindings"].items()}
    ids = sorted(opening)
    require(bool(ids), "Checkpoint has no known agent IDs")
    events = (registry_reader or rpc.registry_events)(live, "publicnode", lo, hi, ids)
    heights = sorted({int(event["blockNumber"], 16)
                      for key in ("wallet_events", "nft_transfers") for event in events[key]})
    hashes = {hi: target["hash"]}
    event_refs = {}
    for offset in range(0, len(heights), 10):
        chunk = heights[offset:offset + 10]
        headers = live.paired_headers(chunk, "registry-event-block")
        for height in chunk:
            header = headers["alchemy"][height]
            require(height not in hashes or hashes[height] == header["hash"],
                    "Registry event header disagrees with the pinned target")
            hashes[height] = header["hash"]
            event_refs[height] = {provider: rows[height]["rpc_id"] for provider, rows in headers.items()}
    require(all(lo <= height <= hi for height in heights), "Registry event outside requested interval")
    unit.validate_events(events, hashes, ids)
    relationships, bind_refs = rpc.read_relationships(live, target, ids)
    end = {"block": hi, "transaction_index": 2**31, "log_index": 2**31}
    bindings = {agent: rpc.position_binding(opening[agent], events, agent, end) for agent in ids}
    for agent, relation in relationships.items():
        require(bindings[agent] is not None and relation["agent_wallet"] == bindings[agent]
                and relation["owner"] not in (None, ZERO), "Registry events and target relationships disagree")

    live.reserve_candidates(candidates)
    live.prefetch_receipts(indexed_rows)
    raw = canonical_receipt_rows(live, indexed_rows, wallet, data["catalog"])
    receipts = rpc.prove_receipts(live, raw, wallet, opening, events, independent=True,
                                  max_receipts=driver.MAX_UNIT_RECEIPTS)
    require(all(row["independent_receipt_matches"] and row["independent_header"] for row in receipts),
            "Independent receipt or transaction header proof is incomplete")
    for row in receipts:
        if row["block"] in hashes and hashes[row["block"]] != row["canonical_header"]["hash"]:
            raise CheckpointMismatch("Candidate block disagrees with other canonical evidence")

    balance_tokens = data["tokens"] if balance_tokens is None else balance_tokens
    closing, balance_refs = rpc.read_balances(live, target, wallet, balance_tokens, group_size=len(balance_tokens))
    held = [token for token, value in closing.items() if value not in (None, "0")]
    metadata, meta_refs = unit.token_metadata(live, target, held)
    inventory, movements = account(wallet, state["inventory"], raw,
                                   {row["tx"]: row["classification"] for row in receipts}, closing, metadata)
    performance = performance_for(state, movements, inventory, target)
    evidence = {"before": before, "after": live.anchors(base, target, "after"),
                "coverage": "alchemy_indexed_wallet_transfers_with_candidate_receipt_and_balance_checks",
                "independent_full_chain_completeness": False,
                "registry_contract": fingerprint, "registry_event_headers": event_refs,
                "indexed_directions": indexed["directions"],
                "cross_direction_duplicates": indexed["cross_direction_duplicates"],
                "catalog_contract_count": len(data["tokens"]), "balance_contract_count": len(balance_tokens),
                "registry_events": events,
                "target_binding_rpc_ids": bind_refs, "target_balance_rpc_ids": balance_refs,
                "target_metadata_rpc_ids": meta_refs, "rpc_namespace": OUT.name + "/rpc-evidence.jsonl"}
    updated = unit.state_for(wallet, target, bindings, inventory, data, SOURCE, evidence)
    updated.update(performance=performance, relationships={str(k): v for k, v in relationships.items()})
    result = unit.empty_result(state, target, evidence)
    result.update(status="indexed_activity_reconciled" if raw else "indexed_empty_reconciled",
                  raw_transfers=raw, transfers=movements, transactions=receipts, performance=performance,
                  relationships=updated["relationships"])
    return updated, result


def run_live(store, job_id):
    started = time.monotonic()
    data = unit.input_data()
    live = TargetedIO(store, job_id)
    try:
        report = run_job(store, job_id, live, lambda state, target: analyze_interval(live, state, target, data))
    finally:
        live.close()
    return {**report, "invocation_wall_seconds": round(time.monotonic() - started, 4)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    start = commands.add_parser("start")
    start.add_argument("wallet", type=str.lower)
    start.add_argument("--blocks", type=int, required=True)
    for command in ("resume", "status"):
        commands.add_parser(command).add_argument("job_id")
    args = parser.parse_args()
    if args.command == "start":
        require(re.fullmatch(r"0x[0-9a-f]{40}", args.wallet), "Invalid Base wallet address")
        require(1 <= args.blocks <= MAX_BLOCKS, "Requested block span outside bounds")
    OUT.mkdir(exist_ok=True)
    with (OUT / ".run.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        store = open_store()
        try:
            if args.command == "start":
                job = store.create_job(args.wallet, args.blocks, LIMITS)
                print(json.dumps({"job_id": job["id"], "requested_block": job["requested_block"]}),
                      file=sys.stderr, flush=True)
                report = run_live(store, job["id"])
            elif args.command == "resume":
                report = run_live(store, args.job_id)
            else:
                report = store.report(args.job_id)
        finally:
            store.db.close()
    print(json.dumps(report, indent=2))
    return 0 if report["status"] == "complete" else 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, RuntimeError, BlockingIOError) as failure:
        print(str(failure), file=sys.stderr)
        sys.exit(1)
