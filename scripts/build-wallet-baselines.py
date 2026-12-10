"""Build write-once, checksum-verified Phase 1 artifacts from local evidence."""
import argparse
from collections import Counter, defaultdict
import csv
from fractions import Fraction
from hashlib import file_digest
import json
from pathlib import Path
import shutil
import time

from wallet_baseline_analysis import (
    METADATA, REGISTRY, TRANSFER, WALLET_KEY, acquire, address_word, abi_word,
    classify_settlement, consume, display_shares_raw, pool_attestation, require, transfer,
)
from wallet_baseline_transfers import extract_wallet_transfers

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / ".agentrail/data"


def digest(path):
    with path.open("rb") as file:
        return file_digest(file, "sha256").hexdigest()


def obj(path):
    return json.loads(path.read_bytes())


def jsonl(path):
    with path.open() as file:
        return [json.loads(line) for line in file]


def csv_rows(path):
    with path.open(newline="") as file:
        return list(csv.DictReader(file))


def check(path, expected, sources):
    checksum = digest(path)
    require(checksum == expected, f"Checksum mismatch: {path}")
    sources[str(path.relative_to(ROOT))] = checksum


def check_manifest(path, sources):
    manifest = obj(path)
    sources[str(path.relative_to(ROOT))] = digest(path)
    for name, meta in manifest["files"].items():
        item = path.parent / name
        require(item.stat().st_size == meta["bytes"], f"Byte count mismatch: {item}")
        check(item, meta["sha256"], sources)
    return manifest


def registry_coverage(data, discovery, sources):
    folder = data / "erc8004"
    recovery = folder / "recovery"
    path = recovery / "coverage_manifest-from-52682246.json"
    check(path, discovery["registry_manifest_sha256"], sources)
    manifest = obj(path)
    require(manifest["chain_id"] == 8453 and manifest["registry"] == REGISTRY, "Registry network mismatch")
    check(recovery / "coverage_manifest.json", manifest["parent_manifest_sha256"], sources)
    archive = folder / ("qntx-" + manifest["archive_revision"]) / "8453/identity.parquet"
    check(archive, manifest["archive_sha256"], sources)
    boundary = folder / "archive-boundary-verification.json"
    sources[str(boundary.relative_to(ROOT))] = digest(boundary)
    edge = obj(boundary)
    require(edge["archive_sha256"] == manifest["archive_sha256"] and edge["events"] == 0
            and edge["status"] == "empty_interval_verified"
            and edge["range"][1] == manifest["archive_boundary_verified_through"], "Archive boundary mismatch")
    pilot = data.parent / "erc8004-history/pilot-48303254-48403253"
    pilot_manifest = obj(pilot / "coverage_manifest.json")
    sources[str((pilot / "coverage_manifest.json").relative_to(ROOT))] = digest(pilot / "coverage_manifest.json")
    for name, checksum in pilot_manifest["sha256"].items():
        if (pilot / name).is_file():
            check(pilot / name, checksum, sources)
    require(str((pilot / "events.jsonl").relative_to(ROOT)) in sources, "Pilot event hash unavailable")
    require(manifest["archive_boundary_verified_through"] + 1 == 48303254
            and pilot_manifest["last_fully_completed_pilot_block"] == manifest["pilot_verified_through"]
            and manifest["first_recovery_block"] == manifest["pilot_verified_through"] + 1,
            "Registry archive/pilot chain is inconsistent")
    next_block = manifest["first_recovery_block"]
    for batch in manifest["completed_batches"]:
        require(batch["first_block"] == next_block and batch["last_block"] >= next_block
                and sum(batch["counts"].values()) == batch["events"], "Registry batch gap or count discrepancy")
        check(recovery / "batches" / batch["file"], batch["sha256"], sources)
        next_block = batch["last_block"] + 1
    require(next_block == manifest["next_block"] == manifest["last_fully_completed_block"] + 1
            and sum(batch["events"] for batch in manifest["completed_batches"]) == manifest["total_new_events"]
            and discovery["registry_through_block"] == manifest["last_fully_completed_block"],
            "Registry discovery cutoff mismatch")
    return manifest


def bind_positions(identity, rows, rpc, transfers):
    by_position = defaultdict(set)
    pairs = defaultdict(set)
    receipt_ids = {}
    transfers = {(row["hash"], row["index"]): row for row in transfers}
    require(len({(row["wallet"], row["transaction_hash"], row["log_index"], row["agent_id"]) for row in rows})
            == len(rows), "Duplicate historical agent binding position")
    for row in rows:
        wallet, tx = row["wallet"], row["transaction_hash"]
        agent, block, index = (int(row[key]) for key in ("agent_id", "block", "log_index"))
        refs = [rpc[ref] for ref in row["rpc_evidence_ids"].split(";")]
        require(row["status"] == "VERIFIED" and all(not ref["error"] for ref in refs), "Invalid binding source")
        calls = [ref for ref in refs if ref["method"] == "eth_call"]
        require(len(calls) == 1 and calls[0]["params"] == [
            {"to": REGISTRY, "data": "0x00339509" + abi_word(agent)}, hex(block)
        ] and address_word(calls[0]["result"]) == wallet, f"Wrong historic wallet read: {agent}/{block}")
        covered = set()
        for ref in refs:
            if ref["method"] != "eth_getLogs":
                continue
            [query] = ref["params"]
            if query["address"] != REGISTRY or not int(query["fromBlock"], 16) <= block <= int(query["toBlock"], 16):
                continue
            topics = query["topics"]
            agent_word = "0x" + abi_word(agent)
            if topics[0] == METADATA and topics[2] == WALLET_KEY:
                slot = 1
            elif topics[0] == TRANSFER:
                slot = 3
            else:
                continue
            require(agent_word in topics[slot], "Candidate agent is outside query topics")
            require(not any(int(log["blockNumber"], 16) == block and log["topics"][slot] == agent_word
                            for log in ref["result"]), "Same-block binding change requires ordered pre-state proof")
            covered.add(topics[0])
        require(covered == {METADATA, TRANSFER}, "Missing same-block mutation queries")
        [receipt] = [ref for ref in refs if ref["method"] == "eth_getTransactionReceipt"]
        result = receipt["result"]
        require(receipt["params"] == [tx] and result["transactionHash"] == tx and result["status"] == "0x1"
                and result["blockHash"] == row["block_hash"] and int(result["blockNumber"], 16) == block
                and int(result["transactionIndex"], 16) == int(row["transaction_index"]),
                "Binding receipt position mismatch")
        movement = transfers[(tx, index)]
        leg = (movement["token"], movement["src"], movement["dst"], movement["raw"], index)
        require(movement["block"] == block and wallet in (leg[1], leg[2])
                and sum(transfer(log) == leg for log in result["logs"]) == 1, "Stored transfer lacks receipt evidence")
        by_position[(wallet, tx)].add(index)
        pairs[wallet].add(agent)
        receipt_ids[tx] = receipt["id"]
    metrics = identity["metrics"]
    require(len(pairs) == metrics["verified_wallets"] and sum(map(len, pairs.values())) == metrics["verified_wallet_agent_pairs"]
            and len(rows) == metrics["verified_exact_transfer_positions"],
            "Binding proof totals mismatch")
    return by_position, pairs, receipt_ids


def replay_trades(trades, bound, receipt_ids, rpc, pool_proofs):
    require(len({(row["wallet"], row["transaction_hash"]) for row in trades}) == len(trades),
            "Historical trade fixture is duplicated")
    pools = {pool: pool_attestation(pool, proof, rpc) for pool, proof in pool_proofs.items()}
    pilot_pool_calls = defaultdict(dict)
    phases = {"pilot": {}, "expansion": {}}
    for ref, call in rpc.items():
        phase = ref.split(":")[0]
        if phase in phases and call["method"] == "eth_getTransactionByHash" and call["result"]:
            phases[phase][call["params"][0]] = call
        if phase == "pilot" and call["method"] == "eth_call" and not call["error"]:
            subject, _, field = call["tag"].partition(":")
            if subject.startswith("0x"):
                pilot_pool_calls[subject][field] = ref
    replay = []
    for trade in trades:
        wallet, tx, asset = (trade[k] for k in ("wallet", "transaction_hash", "asset"))
        phase = "pilot" if trade["source"] == "preserved_pilot" else "expansion"
        receipt_id = "binding:" + receipt_ids[tx]
        receipt = rpc[receipt_id]["result"]
        require(int(receipt["blockNumber"], 16) == int(trade["block"]), "Trade fixture block does not match receipt")
        envelope = phases[phase].get(tx)
        if envelope is None:
            computed = {"side": None, "reason": "Archived transaction envelope is missing"}
        else:
            available_pools = pools
            fields = pilot_pool_calls.get(tx)
            if fields and all(k in fields for k in ("factory", "token0", "token1", "parameter", "factory_pool")):
                refs = [fields[k] for k in ("factory", "token0", "token1", "parameter", "factory_pool")]
                factory, token0, token1, pool = [address_word(rpc[refs[i]]["result"]) for i in (0, 1, 2, 4)]
                proof = {"factory": factory, "token0": token0, "token1": token1, "evidence_ids": refs}
                available_pools = {**pools, pool: pool_attestation(pool, proof, rpc)}
            computed = classify_settlement(wallet, asset, receipt, envelope["result"], bound[(wallet, tx)],
                                           available_pools, exact_pool_block=False)
        expected = {"side": trade["classification"].removeprefix("CONFIRMED_"),
                    "b20_raw": str(int(trade["wallet_b20_raw"])), "usdc_raw": trade["settled_usdc_raw"]}
        parity = all(computed.get(k) == v for k, v in expected.items())
        replay.append({"wallet": wallet, "tx": tx, "block": int(trade["block"]), "asset": asset,
                       "expected": expected, "replayed": computed, "parity": parity,
                       "archive_evidence": {"receipt": receipt_id, "envelope": envelope and phase + ":" + envelope["id"]}})
    return replay


def balance_proofs(row, rpc):
    wallet, token = row["wallet"], row["token"]
    evidence = {}
    for anchor in row["balance_and_multiplier_evidence"]:
        block = anchor["block"]
        responses = {}
        for ref in anchor["evidence_ids"]:
            item = rpc[ref]
            payload, at = item["params"]
            if item["method"] != "eth_call" or item["error"] or at != hex(block) or payload["to"] != token:
                continue
            responses[payload["data"]] = int(item["result"], 16)
        require(responses.get("0x70a08231" + abi_word(wallet)) == anchor["balance_raw"]
                and responses.get("0x1b3ed722") == anchor["multiplier_wad"]
                and anchor["multiplier_wad"] > 0, "Inventory balance or multiplier evidence mismatch")
        require(block not in evidence, "Duplicate inventory anchor")
        evidence[block] = anchor
    return evidence


def replay_inventory(inventory, movements, replay, sale_rows, rpc, cutoff):
    sales = {(row["wallet"], row["hash"]): row for row in sale_rows if row["side"] == "CONFIRMED_SELL"}
    # Keep the published result immutable. The replay must independently support
    # an acquisition before it can price a carry-forward lot.
    trades = {(row["wallet"], row["tx"]): row for row in replay if row["parity"]}
    records = []
    evaluated_sales = []
    require({(row["wallet"], row["token"]) for row in inventory} == set(movements),
            "Inventory pair set differs from the selected transfer export")
    for row in inventory:
        wallet, token = row["wallet"], row["token"]
        anchors = balance_proofs(row, rpc)
        opening, closing = row["opening_anchor_block"], row["closing_block"]
        flows = movements[(wallet, token)]
        require(closing == cutoff and opening < flows[0]["block"] <= flows[-1]["block"] <= closing
                and anchors[opening]["balance_raw"] == row["opening_balance_raw"]
                and anchors[closing]["balance_raw"] == row["closing_balance_raw"], "Invalid inventory boundaries")
        lots = []
        if row["opening_balance_raw"]:
            acquire(lots, {"opening_through_block": opening}, row["opening_balance_raw"], None)
        issues = set(row["issues"])
        raw_balance = row["opening_balance_raw"]
        by_block = defaultdict(list)
        for flow in flows:
            by_block[flow["block"]].append(flow)
        for block in sorted(set(by_block) | set(anchors)):
            for flow in by_block[block]:
                if flow["src"] == flow["dst"] or not flow["raw"]:
                    continue
                tx, index, raw = flow["hash"], flow["index"], flow["raw"]
                trade = trades.get((wallet, tx))
                unique_leg = (trade is not None and trade["asset"] == token
                              and trade["replayed"]["stock_log_indices"] == [index]
                              and int(trade["replayed"]["b20_raw"]) == raw)
                if flow["dst"] == wallet:
                    basis = (Fraction(int(trade["replayed"]["usdc_raw"]))
                             if unique_leg and trade["replayed"]["side"] == "BUY" else None)
                    acquire(lots, {"block": block, "tx": tx, "log_index": index}, raw, basis)
                    raw_balance += raw
                else:
                    cost, unknown, unmatched, allocations = consume(lots, raw)
                    raw_balance -= raw
                    if unmatched:
                        issues.add("FIFO_OUTFLOW_EXCEEDS_RECONSTRUCTED_LOTS")
                    if (wallet, tx) in sales and unique_leg and trade["replayed"]["side"] == "SELL":
                        sale = sales[(wallet, tx)]
                        verified = sale["realized_usdc_raw_exact"]
                        expected = Fraction(verified["numerator"], verified["denominator"]) if verified else None
                        calculated = Fraction(int(trade["replayed"]["usdc_raw"])) - cost
                        evaluated_sales.append({"wallet": wallet, "tx": tx, "sale_block": block,
                                                "archived_pnl_usdc_raw_exact": None if expected is None else str(expected),
                                                "replayed_pnl_usdc_raw_exact": str(calculated)
                                                if expected is not None and not (unknown or unmatched or issues) else None,
                                                "unknown_raw": str(unknown), "unmatched_raw": str(unmatched),
                                                "allocations": allocations})
            if block in anchors and raw_balance != anchors[block]["balance_raw"]:
                issues.add("RAW_BALANCE_MISMATCH_AT_ARCHIVED_ANCHOR")
        if sum(lot["raw"] for lot in lots) != row["closing_balance_raw"]:
            issues.add("FIFO_LOT_TOTAL_MISMATCH_AT_CLOSE")
        if sum(lot["raw"] for lot in lots if lot["basis"] is None) != row["closing_units_without_basis_raw"]:
            issues.add("FIFO_UNKNOWN_QUANTITY_DIFFERS_FROM_ARCHIVE")
        reconciled = not issues
        close = anchors[closing]
        records.append({
            "wallet": wallet, "token": token, "decimals": row["decimals"], "opening_block": opening,
            "opening_balance_raw": str(row["opening_balance_raw"]), "through_block": closing,
            "opening_evidence_ids": anchors[opening]["evidence_ids"],
            "closing_balance_raw": str(close["balance_raw"]), "close_evidence_ids": close["evidence_ids"],
            "closing_multiplier_wad": str(close["multiplier_wad"]),
            "closing_display_raw": str(display_shares_raw(close["balance_raw"], close["multiplier_wad"])),
            "multiplier_changed": len({v["multiplier_wad"] for v in anchors.values()}) > 1,
            "reconciled": reconciled, "issues": sorted(issues),
            "lots": [{"source": lot["source"], "raw": str(lot["raw"]),
                      "basis_usdc_raw_exact": None if lot["basis"] is None else str(lot["basis"])}
                     for lot in lots] if reconciled else None,
        })
    return records, evaluated_sales


def build(data):
    started, cpu_started = time.perf_counter(), time.process_time()
    sources = {}
    binding = data / "agent-b20"
    pilot = data / "trading-performance"
    expansion = pilot / "expansion-2026-11-28"
    b20 = data / "b20"
    identity = check_manifest(binding / "summary_manifest.json", sources)
    check_manifest(pilot / "summary_manifest.json", sources)
    performance = check_manifest(expansion / "summary_manifest.json", sources)
    for name, checksum in performance["source_checksums"].items():
        check(pilot / name, checksum, sources)
    discovery = obj(binding / "local_intersection_manifest.json")
    coverage_path = b20 / "coverage_manifest.json"
    check(coverage_path, discovery["b20_coverage_manifest_sha256"], sources)
    coverage = obj(coverage_path)
    first, cutoff = coverage["blocks"]
    require(coverage["chain_id"] == discovery["chain_id"] == 8453
            and coverage["blocks"] == discovery["b20_blocks"] == identity["history_scope"]["b20_blocks"]
            and coverage["state"] == "complete" and coverage["complete_ranges"] == [[first, cutoff]]
            and coverage["complete_through"] == cutoff and not coverage["unfinished_ranges"]
            and coverage["verified_blocks"] == cutoff - first + 1, "Transfer coverage has a gap")
    preflight = obj(b20 / "preflight.json")
    sources[str((b20 / "preflight.json").relative_to(ROOT))] = digest(b20 / "preflight.json")
    require(preflight["chain_id"] == 8453 and [preflight["first_block"], preflight["last_block"]] == [first, cutoff]
            and preflight["finalized_head"] >= cutoff and preflight["catalog_sha256"] == coverage["catalog_sha256"],
            "Transfer preflight does not agree with the coverage manifest")
    check(b20 / "contracts-8453.json", coverage["catalog_sha256"], sources)
    catalog = obj(b20 / "contracts-8453.json")
    require(len(catalog) == coverage["catalog_contracts"], "Catalog size mismatch")
    participants = b20 / "b20_unique_wallets.csv"
    check(participants, discovery["b20_participant_sha256"], sources)
    participant_set = {row["address"] for row in csv_rows(participants)}
    require(len(participant_set) == coverage["unique_nonzero_participants"]
            and discovery["b20_transfer_sha256"] == coverage["exports"]["transfers"]["sha256"], "Export provenance mismatch")
    registry = registry_coverage(data, discovery, sources)
    registry_end = registry["last_fully_completed_block"]
    require(registry_end == identity["history_scope"]["discovery_registry_through"]
            and registry["opening_state_block"] == first - 1 and registry["target_end"] == cutoff,
            "Registry manifest targets do not match the transfer snapshot")

    binding_rows = csv_rows(binding / "historically_verified_bindings.csv")
    wallets = {row["wallet"] for row in binding_rows}
    require(wallets <= participant_set, "Verified wallet absent from the participant export")
    transfer_path = b20 / "b20_transfers.csv"
    transfer_start = time.perf_counter()
    flows = extract_wallet_transfers(transfer_path, wallets, catalog, coverage)
    transfer_seconds = time.perf_counter() - transfer_start
    sources[str(transfer_path.relative_to(ROOT))] = coverage["exports"]["transfers"]["sha256"]
    archived_flows = [{**{k: v for k, v in row.items() if k != "transaction_hash"},
                       "hash": row["transaction_hash"]} for row in jsonl(pilot / "local_b20_wallet_inventory_flows.jsonl")]
    require(flows == sorted(archived_flows, key=lambda row: (row["block"], row["index"])),
            "Local inventory flows do not match the complete wallet slice")

    rpc = {}
    for source, file in (("binding", binding / "verification_rpc_evidence.jsonl"),
                         ("pilot", pilot / "settlement_rpc_evidence.jsonl"),
                         ("expansion", expansion / "settlement_rpc_evidence.jsonl")):
        rows = jsonl(file)
        require(len({row["id"] for row in rows}) == len(rows), "Duplicate RPC evidence ID")
        rpc.update((source + ":" + row["id"], row) for row in rows)
    bound, pairs, receipt_ids = bind_positions(identity, binding_rows,
                                               {key[8:]: row for key, row in rpc.items() if key.startswith("binding:")}, flows)
    headers = {int(row["result"]["number"], 16): row["result"] for row in rpc.values()
               if row["method"] == "eth_getBlockByNumber" and row["result"]}
    cutoff_header = headers.get(cutoff)
    trade_rows = csv_rows(expansion / "verified_trades.csv")
    replay_start = time.perf_counter()
    replay = replay_trades(trade_rows, bound, receipt_ids, rpc, obj(expansion / "pool_provenance.json"))
    replay_seconds = time.perf_counter() - replay_start
    expected = Counter(row["expected"]["side"] for row in replay)
    require(dict(expected) == {side: performance["all_transaction_classification"]["CONFIRMED_" + side]
                               for side in ("BUY", "SELL")}, "Historical trade set count mismatch")

    wallet_flows, moves, candidate = defaultdict(list), defaultdict(list), defaultdict(list)
    for flow in flows:
        for wallet in {flow["src"], flow["dst"]} & wallets:
            wallet_flows[wallet].append(flow)
            moves[(wallet, flow["token"])].append(flow)
    for row in jsonl(expansion / "final_transactions.jsonl"):
        candidate[row["wallet"]].append(row)
    inventory_start = time.perf_counter()
    inventory, sale_replay = replay_inventory(jsonl(expansion / "wallet_token_inventory.jsonl"),
                                              moves, replay, jsonl(expansion / "trade_pnl.jsonl"), rpc, cutoff)
    inventory_seconds = time.perf_counter() - inventory_start

    positions_by_wallet = defaultdict(list)
    for row in inventory:
        positions_by_wallet[row["wallet"]].append(row)
    trades_by_wallet = defaultdict(list)
    for row in replay:
        trades_by_wallet[row["wallet"]].append(row)
    published = {row["wallet"]: row for row in jsonl(expansion / "wallet_performance.jsonl")}
    require(set(published) == set(pairs) == set(candidate), "Wallet scope mismatch")
    records = []
    for wallet in sorted(wallets):
        profile = published[wallet]
        scoped = wallet_flows[wallet]
        covered_txs = {row["hash"] for row in candidate[wallet]}
        require(covered_txs <= {row["hash"] for row in scoped}
                and len(covered_txs) == profile["analyzed_transactions"],
                "Published analysis scope does not reconcile to the wallet transfer slice")
        analyzed = max((row for row in scoped if row["hash"] in covered_txs), key=lambda x: (x["block"], x["index"]))
        require(analyzed["block"] == profile["last_analyzed_block"]
                and analyzed["timestamp"] == profile["last_analyzed_utc"], "Last analyzed transaction mismatch")
        last_transfer = scoped[-1]
        outside = sorted({row["hash"] for row in scoped} - covered_txs)
        reasons = []
        if registry_end < cutoff:
            reasons.append("ERC8004_DISCOVERY_GAP")
        if outside:
            reasons.append("B20_TRANSACTIONS_OUTSIDE_HISTORICAL_ANALYSIS")
        if cutoff_header is None:
            reasons.append("CANONICAL_CUTOFF_HEADER_MISSING")
        if any(not row["reconciled"] for row in positions_by_wallet[wallet]):
            reasons.append("FIFO_INVENTORY_REPLAY_MISMATCH")
        if any(not row["parity"] for row in trades_by_wallet[wallet]):
            reasons.append("ARCHIVED_SETTLEMENT_REPLAY_MISMATCH")
        if any(not row["replayed"].get("same_block_pool_proof") for row in trades_by_wallet[wallet]):
            reasons.append("EXACT_BLOCK_POOL_PROOF_INCOMPLETE")
        # The historical source covers only observed token pairs. Unseen token
        # holdings need an opening read if a later delta touches that token.
        eligible = not reasons
        through_hash = cutoff_header["hash"] if eligible else None
        records.append({
            "wallet": wallet, "agent_ids": sorted(pairs[wallet]), "safe_incremental_refresh_eligible": eligible,
            "ineligible_reasons": reasons, "verified_through_block": cutoff if eligible else None,
            "verified_through_hash": through_hash,
            "verified_through_timestamp_unix": int(cutoff_header["timestamp"], 16) if eligible else None,
            "analysis_completed_at": None,
            "last_analyzed_transaction": {k: analyzed[k] for k in ("block", "hash", "index", "timestamp")},
            "last_observed_b20_transfer": {k: last_transfer[k] for k in ("block", "hash", "index", "timestamp")},
            "transfer_coverage": {"from_block": first, "through_block": cutoff, "scope": "pinned catalog collector export",
                                  "transfer_count": len(scoped), "distinct_transactions": len({x["hash"] for x in scoped})},
            "identity_coverage": {"registry_discovery_through": registry_end,
                                  "registry_gap_to_snapshot": [registry_end + 1, cutoff],
                                  "verified_positions": sum(len(bound[(wallet, tx)]) for tx in covered_txs)},
            "classification_coverage": {"archived_candidate_transactions": len(covered_txs),
                                        "outside_archived_candidate_transactions": outside,
                                        "archived_unresolved_transactions": profile["unresolved_transactions"]},
            "inventory": {"observed_pairs": len(positions_by_wallet[wallet]),
                          "unreconciled_pairs": sum(not row["reconciled"] for row in positions_by_wallet[wallet]),
                          "scope": "observed token pairs with archive reads; other catalog holdings unknown"},
            "historical_performance": {key: profile[key] for key in (
                "buys", "sells", "confirmed_usdc_volume", "full_fifo_basis_sales", "incomplete_fifo_basis_sales",
                "verified_realized_fifo_usdc_before_network_fees", "realized_fifo_exact_before_network_fees",
                "wallet_wide_pnl_status")},
        })
    metrics = {
        "external_calls": 0, "archive_transfer_rows_scanned": coverage["exports"]["transfers"]["rows"],
        "archive_transfer_bytes_scanned": coverage["exports"]["transfers"]["bytes"], "wallet_transfer_rows": len(flows),
        "wallet_transfer_transactions": len({(wallet, x["hash"]) for wallet, rows in wallet_flows.items() for x in rows}),
        "wallets_with_b20_transactions_outside_archived_analysis": sum(
            bool(row["classification_coverage"]["outside_archived_candidate_transactions"]) for row in records),
        "archive_rpc_evidence_records_loaded": len(rpc), "archived_trade_receipts_replayed": len(replay),
        "inventory_pairs_replayed": len(inventory), "verified_binding_positions": sum(map(len, bound.values())),
        "transfer_extract_wall_seconds": round(transfer_seconds, 4), "trade_replay_wall_seconds": round(replay_seconds, 4),
        "inventory_replay_wall_seconds": round(inventory_seconds, 4),
        "total_wall_seconds": round(time.perf_counter() - started, 4),
        "total_cpu_seconds": round(time.process_time() - cpu_started, 4),
    }
    metrics["per_wallet_fixture_transactions"] = {
        "min": min(map(len, candidate.values())),
        "median": sorted(map(len, candidate.values()))[len(records) // 2],
        "max": max(map(len, candidate.values())),
    }
    eligible_count = sum(row["safe_incremental_refresh_eligible"] for row in records)
    summary = {
        "chain_id": 8453, "wallets": len(records), "eligible_wallets": eligible_count,
        "ineligible_wallets": len(records) - eligible_count,
        "ineligibility_counts": Counter(reason for row in records for reason in row["ineligible_reasons"]),
        "b20": {"contracts": len(catalog), "catalog_sha256": coverage["catalog_sha256"], "covered_blocks": [first, cutoff],
                "scope": "collector-reported traversal, checksum-verified locally for the pinned catalog",
                "cutoff_header_found_in_archived_evidence": cutoff_header is not None},
        "erc8004": {"registry": REGISTRY, "registry_discovery_through": registry_end,
                    "opening_state_required_at": first - 1, "gap_through_opening": [registry_end + 1, first - 1],
                    "gap_through_cutoff": [registry_end + 1, cutoff], "recovery_batches": len(registry["completed_batches"]),
                    "unique_wallet_transfer_positions": sum(map(len, bound.values())),
                    "exact_agent_binding_positions": len(binding_rows), "verified_wallet_agent_pairs": sum(map(len, pairs.values())),
                    "scope": "archive digest, boundary/pilot and recovery batch checksums plus manifest interval continuity, and point-in-time wallet proofs"},
        "parity": {"expected": dict(expected), "matched": Counter(row["expected"]["side"] for row in replay if row["parity"]),
                   "exact_block_pool_proof_matches": Counter(row["expected"]["side"] for row in replay
                                                              if row["parity"] and row["replayed"]["same_block_pool_proof"]),
                   "mode": "replay of positive historical fixtures with archived allowlisted pool attestations; exact-block subset reported independently",
                   "mismatches": Counter(row["replayed"].get("reason", "Side or raw amounts differ")
                                        for row in replay if not row["parity"])},
        "fifo": {"observed_pairs": len(inventory), "reconciled_pairs": sum(row["reconciled"] for row in inventory),
                 "pairs_with_multiplier_changes": sum(row["multiplier_changed"] for row in inventory),
                 "archived_verified_sales": performance["realized_pnl"]["sales_with_complete_fifo_basis"],
                 "archived_incomplete_sales": performance["realized_pnl"]["sales_with_incomplete_fifo_basis"],
                 "sale_allocations_replayed": len(sale_replay),
                 "open_pairs": sum(int(row["closing_balance_raw"]) > 0 for row in inventory),
                 "open_pairs_with_unknown_basis": sum(bool(row["lots"]) and any(
                     lot["basis_usdc_raw_exact"] is None for lot in row["lots"]) for row in inventory),
                 "incomplete_sales_preserved": sum(row["archived_pnl_usdc_raw_exact"] is None
                                                    and row["replayed_pnl_usdc_raw_exact"] is None for row in sale_replay),
                 "verified_sales_matching_exact_pnl": sum(row["archived_pnl_usdc_raw_exact"] is not None
                                                          and row["archived_pnl_usdc_raw_exact"] == row["replayed_pnl_usdc_raw_exact"]
                                                          for row in sale_replay),
                 "wallet_wide_pnl_eligible": 0},
        "remaining_blockers": [
            "Establish the missing ERC-8004 discovery interval and historical registry state at the chosen checkpoint.",
            "Find or independently verify a canonical finalized header at the actual starting block.",
            "Validate exact-block pool provenance or an explicitly justified reuse policy for incoming classifications.",
            "Reconcile previously unseen token holdings at the opening anchor and carry unknown basis explicitly.",
            "Validate live bounded pagination and finality with a separately scoped provider sample before checkout.",
        ],
        "source_sha256": sources,
    }
    return records, inventory, replay, sale_replay, metrics, summary


STATE_PROPOSAL = {
    "schema_version": 1,
    "identity": ["chain_id", "wallet", "revision"],
    "checkpoint": ["from_block", "through_block", "through_block_hash", "through_block_timestamp", "completed_at",
                   "source_manifest_sha256", "catalog_sha256", "classifier_version", "last_delta_digest"],
    "coverage": {
        "dimensions": ["b20_transfer_scan", "historic_wallet_binding", "settlement_classification",
                       "observed_token_inventory", "fifo_basis"],
        "fields_per_dimension": ["from_block", "through_block", "status", "gaps", "evidence_ref"],
        "cursor_rule": "Only a validated contiguous interval with a canonical hash can advance the checkpoint.",
    },
    "last_observed_transaction": ["block", "transaction_hash", "transaction_index", "log_index", "timestamp"],
    "per_token": ["address", "raw_balance", "decimals", "multiplier_wad", "anchor_evidence_ref", "ordered_lots"],
    "per_lot": ["acquisition_position_or_opening_anchor", "remaining_raw", "remaining_basis_usdc_raw_exact_or_null"],
    "aggregates": ["verified_buys", "verified_sells", "settled_usdc_raw", "verified_fifo_sale_count",
                   "incomplete_fifo_sale_count", "partial_realized_before_fees_usdc_raw_exact_or_null"],
    "deduplication": {
        "evidence_key": ["block_hash", "transaction_hash", "log_index"],
        "trade_key": ["chain_id", "wallet", "transaction_hash"],
        "commit_guard": ["prior_revision", "prior_through_hash", "delta_digest"],
    },
    "encoding": "Raw quantities are decimal strings. Exact basis is an integer or numerator/denominator string. "
                "Null means unknown. A token without an opening anchor has unknown holdings until verified.",
    "materialization": "The checkpoint holds current lots and totals. Keep immutable delta evidence by digest, "
                       "outside the checkpoint. Empty complete deltas update coverage while preserving observation and totals.",
}


def write_outputs(destination, results):
    destination.mkdir(parents=True, exist_ok=False)
    records, inventory, replay, sales, metrics, summary = results
    try:
        for name, rows in [("wallet_baselines.jsonl", records), ("fifo_inventory.jsonl", inventory),
                           ("classification_replay.jsonl", replay), ("sale_fifo_replay.jsonl", sales)]:
            with (destination / name).open("x") as file:
                for row in rows:
                    file.write(json.dumps(row, sort_keys=True) + "\n")
        with (destination / "eligibility.csv").open("x", newline="") as file:
            writer = csv.writer(file)
            writer.writerow(["wallet", "eligible", "verified_through_block", "reasons"])
            for row in records:
                writer.writerow([row["wallet"], str(row["safe_incremental_refresh_eligible"]).lower(),
                                 row["verified_through_block"], ";".join(row["ineligible_reasons"])])
        for name, value in (("local_workload.json", metrics), ("summary.json", summary),
                            ("incremental_state_proposal.json", STATE_PROPOSAL)):
            (destination / name).write_text(json.dumps(value, indent=2, sort_keys=True) + "\n")
        with (destination / "SHA256SUMS").open("x") as file:
            for path in sorted(destination.iterdir()):
                if path.name != "SHA256SUMS":
                    file.write(f"{digest(path)}  {path.name}\n")
    except Exception:
        shutil.rmtree(destination)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-name", default="wallet-refresh-phase1", help="New directory directly under .agentrail/data")
    destination = DATA / parser.parse_args().output_name
    require(destination.parent == DATA and not destination.exists(), "Choose a new output directory under .agentrail/data")
    results = build(DATA)
    write_outputs(destination, results)
    print(json.dumps({k: v for k, v in results[-1].items() if k != "source_sha256"}, indent=2))


if __name__ == "__main__":
    main()
