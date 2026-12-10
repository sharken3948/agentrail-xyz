"""Read-only seven-day wallet report. Local analysis jobs never commit refresh checkpoints."""
import argparse
from collections import defaultdict
from datetime import datetime, timezone
import fcntl
from fractions import Fraction
from functools import partial
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import re
import sys
import time

from wallet_baseline_analysis import REGISTRY, SWAP, USDC, ZERO, abi_word, require, transfer
from wallet_refresh_capacity import paired_finalized, read_registry
from wallet_refresh_engine import account, digest, seed_inventory
from wallet_refresh_jobs import JobLimit

SCRIPT = Path(__file__).resolve().parent
spec = spec_from_file_location("report_refresh_worker", SCRIPT / "wallet-refresh-worker.py")
worker = module_from_spec(spec)
spec.loader.exec_module(worker)
engine, rpc, unit = worker.engine, worker.engine.rpc, worker.engine.unit
OUT = unit.DATA / "wallet-refresh-phase4d"
PHASE_CAP = 147
SECONDS = 604_800
MAX_SPAN = 3_300_000
CANDIDATE_SLICE = 10
LIMITS = {**engine.LIMITS, "requests": PHASE_CAP, "methods": 1000, "candidates": 96,
          "response_bytes": 25_000_000, "elapsed_ms": 250_000}
ADDRESS = re.compile(r"0x[0-9a-f]{40}")


class ReportIO(engine.TargetedIO):
    output = OUT
    request_cap = PHASE_CAP

    def finalized(self):
        return paired_finalized(self)


def atomic_json(path, value):
    temporary = path.with_suffix(".tmp")
    with temporary.open("w") as handle:
        json.dump(value, handle, indent=2)
        handle.write("\n")
        handle.flush()
    temporary.replace(path)


def open_meter(path, checkpoint):
    store = engine.TargetedStore(path)
    store.seed(checkpoint)
    job_id = digest([checkpoint["wallet"], 0, checkpoint["header"]["block"] + 1])
    if not store.job(job_id):
        store.create_job(checkpoint["wallet"], 1, LIMITS)
    store.resume(job_id)
    return store, job_id


def chunks(items, size=10):
    for offset in range(0, len(items), size):
        yield items[offset:offset + size]


def batch(live, provider, calls):
    return [row for group in chunks(calls) for row in live.batch(provider, group, optional=True)]


def rpc_metrics(first, last):
    journal = OUT / "rpc-evidence.jsonl"
    rows = rpc.jsonl(journal) if journal.exists() else []
    attempt = [r for r in rows if r["phase"] == "attempt" and first <= r["id"] <= last]
    result = [r for r in rows if r["phase"] == "result" and first <= r["id"] <= last]
    return {"http_attempts": len(attempt), "http_responses": sum(r["status"] is not None for r in result),
            "methods": sum(len(r["calls"]) for r in attempt),
            "estimated_alchemy_cu": sum(rpc.COSTS[c["method"]] for r in attempt if r["provider"] == "alchemy" for c in r["calls"]),
            "response_bytes": sum(r["response_bytes"] for r in result),
            "rpc_seconds": round(sum(r["elapsed_ms"] for r in result) / 1000, 3)}


def phase4c_opening():
    prior = rpc.verified_phase("wallet-refresh-phase4c")
    opening = rpc.load(prior / "seven-day-opening.json")["opening"]
    target = rpc.load(prior / "plan.json")["common_end"]
    ledger = rpc.jsonl(prior / "rpc-evidence.jsonl")
    [entry] = [call for row in ledger if row["phase"] == "result" and row["id"] == 138 for call in row["calls"]
               if call["label"] == "forward-catalog-balances"]
    return opening, target, entry


def raw_aggregate(result, block, count):
    values = rpc.aggregate_result(result, block, count)
    raw = bytes.fromhex(result[2:])
    def word(at):
        return int.from_bytes(raw[at:at + 32])
    start = word(0) + 32
    output = []
    for i, value in enumerate(values, 1):  # Slot zero is the block-number control.
        item = start + word(start + i * 32)
        body = item + word(item + 32)
        size = word(body)
        output.append({"value": value, "success": word(item) == 1, "returned_bytes": size,
                       **({"return_data": "0x" + raw[body + 32:body + 32 + size].hex()} if value is None else {})})
    return output


def diagnose(live, checkpoint, data):
    opening, closing, record = phase4c_opening()
    live.finalized()
    live.anchors(opening, closing, "diagnostic")
    calldata = "0x70a08231" + abi_word(checkpoint["wallet"])
    expected = rpc.aggregate_data([(token, calldata) for token in data["tokens"]])
    check = {"blockHash": opening["hash"], "requireCanonical": True}
    require(record["params"] == [{"to": rpc.MULTICALL, "data": expected}, check], "Archived balance call does not match catalog")
    balances = raw_aggregate(record["result"], opening["block"], len(data["tokens"]))
    failed = {token: row for token, row in zip(data["tokens"], balances, strict=True) if row["value"] is None}
    require(len(failed) == 20, "Unexpected historical opening failures")
    refs = {}
    for provider in ("alchemy", "publicnode"):
        for label, header in (("opening_code", opening), ("closing_code", closing)):
            params = {"blockHash": header["hash"], "requireCanonical": True}
            refs[provider, label] = batch(live, provider, [(label, "eth_getCode", [token, params]) for token in failed])
    direct = batch(live, "alchemy", [("opening_direct_balance", "eth_call", [{"to": token, "data": calldata}, check])
                                     for token in failed])
    rows = []
    for index, (token, archived) in enumerate(failed.items()):
        codes = {f"{p}_{t}": {"present": row["result"] not in (None, "0x") if not row["error"] else None,
                             "rpc_id": row["id"], "error": row["error"]}
                 for (p, t), values in refs.items() for row in [values[index]]}
        old = [codes[p + "_opening_code"]["present"] for p in ("alchemy", "publicnode")]
        later = [codes[p + "_closing_code"]["present"] for p in ("alchemy", "publicnode")]
        read = direct[index]
        if old == [False, False] and later == [True, True] and archived["returned_bytes"] == 0 and (
                not read["error"] and read["result"] == "0x" or read["error"] and
                "revert" in str(read["error"]).lower()):
            cause = "no_code_at_opening_present_at_target"
        elif any(value is None for value in old) or old[0] != old[1]:
            cause = "provider_evidence_unavailable_or_disagreed"
        elif old == [True, True] and read["error"] and "revert" in str(read["error"]).lower():
            cause = "contract_balance_call_reverted"
        elif old == [True, True] and not read["error"] and re.fullmatch(r"0x[0-9a-fA-F]{64}", read["result"] or ""):
            cause = "aggregate_direct_disagreement"
        else:
            cause = "other_return_shape"
        rows.append({"token": token, "cause": cause, "archived_multicall": archived, "code": codes,
                     "direct": {k: read[k] for k in ("id", "result", "error")}})
    return {"wallet": checkpoint["wallet"], "opening": opening, "closing": closing, "archived_rpc": record["id"],
            "tokens": rows}


def period(live, checkpoint, height=None):
    head = live.finalized()
    require(height is None or height <= head["block"], "Requested endpoint has not finalized")
    target = live.target(height or head["block"])
    cutoff = target["timestamp_unix"] - SECONDS
    # Initial density is only a hint. Certify the boundary against actual
    # adjacent canonical timestamps, including runs of equal timestamps.
    basis = checkpoint["header"]
    elapsed = target["timestamp_unix"] - basis["timestamp_unix"]
    rate = (target["block"] - basis["block"]) / elapsed if elapsed > 0 else 5
    rate = rate if 1 <= rate <= 10 else 5
    lower = max(0, target["block"] - MAX_SPAN)
    upper = target["block"]
    guess = max(lower + 1, round(upper - SECONDS * rate))
    previous = None
    for _ in range(25):
        candidate = live.target(guess)
        timestamp = candidate["timestamp_unix"]
        if timestamp <= cutoff:
            lower, previous = guess, candidate
            if timestamp == cutoff and upper - lower > 5:
                # Base can yield multiple blocks with the same timestamp.
                neighbours = list(range(guess + 1, min(guess + 9, upper) + 1))
                headers = live.paired_headers(neighbours, "opening-neighbours")["alchemy"]
                for h in neighbours:
                    if headers[h]["timestamp_unix"] > cutoff:
                        return previous, target, headers[h], cutoff
                    lower, previous = h, headers[h]
        else:
            upper = guess
        if upper - lower == 1:
            require(previous is not None, "Seven-day opening lies outside the supported block span")
            next_header = live.target(upper)
            require(previous["timestamp_unix"] <= cutoff < next_header["timestamp_unix"], "Invalid timestamp boundary")
            return previous, target, next_header, cutoff
        estimate = guess + round((cutoff - timestamp) * rate)
        guess = estimate if lower < estimate < upper else (lower + upper) // 2
    raise ValueError("Timestamp boundary could not be established within budget")


def registry(live, opening, target, ids, data):
    live.prefetch_identity(opening, data["registry_trust"])
    first = unit.registry_identity(live, opening, data["registry_trust"])
    live.prefetch_identity(target, data["registry_trust"])
    last = unit.registry_identity(live, target, data["registry_trust"])
    initial, initial_refs = rpc.read_relationships(live, opening, ids)
    require(all(rel["owner"] not in (None, ZERO) and rel["agent_wallet"] is not None for rel in initial.values()),
            "Opening registry relationships unavailable")
    bindings = {agent: rel["agent_wallet"] for agent, rel in initial.items()}
    events = read_registry(live, "publicnode", opening["block"] + 1, target["block"], ids,
                           topics=rpc.registry_topics, max_blocks=MAX_SPAN, max_queries=330)
    heights = sorted({int(log["blockNumber"], 16) for key in ("wallet_events", "nft_transfers") for log in events[key]})
    hashes = {target["block"]: target["hash"]}
    for group in chunks(heights):
        for height, header in live.paired_headers(group, "registry-events")["alchemy"].items():
            if height in hashes:
                require(hashes[height] == header["hash"], "Registry target hash mismatch")
            hashes[height] = header["hash"]
    unit.validate_events(events, hashes, ids)
    end, last_refs = rpc.read_relationships(live, target, ids)
    stop = {"block": target["block"], "transaction_index": 2**31, "log_index": 2**31}
    require(all(rel["owner"] not in (None, ZERO) and
                rpc.position_binding(bindings[agent], events, agent, stop) == rel["agent_wallet"]
                for agent, rel in end.items()), "Registry relationships do not reconcile")
    return {"bindings": bindings, "events": events, "identity": [first, last],
            "relationship_rpc_ids": [initial_refs, last_refs]}


def anchored_balances(live, opening, target, wallet, data):
    assets = {}
    for key, header in (("opening", opening), ("closing", target)):
        try:
            balances, refs = rpc.read_balances(live, header, wallet, data["tokens"], group_size=len(data["tokens"]))
            assets[key] = {"values": balances, "rpc_ids": refs}
        except JobLimit:
            raise
        except (ValueError, KeyError, TypeError) as error:
            assets[key] = {"values": dict.fromkeys(data["tokens"]), "rpc_ids": [], "reason": live.safe_error(error)}
    held = [token for token, balance in assets["closing"]["values"].items() if balance not in ("0", None)]
    try:
        metadata, refs = unit.token_metadata(live, target, held)
    except JobLimit:
        raise
    except (ValueError, KeyError, TypeError):
        metadata, refs = {}, []
    assets.update(metadata=metadata, metadata_rpc_ids=refs)
    return assets


def direct_transfer(value, row, envelope):
    """Recognize an unambiguous ERC-20 transfer() call at the wallet boundary."""
    if not envelope or row["raw"] == "0" or ZERO in (row["from"], row["to"]) or row["from"] == row["to"]:
        return False
    if any(log["topics"] and log["topics"][0] == SWAP or
           log["address"] == USDC and (leg := transfer(log)) and any(a in leg[1:3] for a in (row["from"], row["to"]))
           for log in value["logs"]):
        return False
    return (
        value["to"] == envelope.get("to") == row["token"] and value["from"] == envelope.get("from") == row["from"] and
        envelope.get("hash") == row["tx"] and all(envelope.get(k) == value[k] for k in
            ("blockNumber", "blockHash", "transactionIndex")) and envelope.get("value") == "0x0" and
        envelope.get("input") == "0xa9059cbb" + abi_word(row["to"]) + abi_word(int(row["raw"])))


def verify_candidates(live, entries, wallet, data, registry_state):
    """Isolate incomplete proof to its own transaction and retain verified token legs."""
    heights = sorted({group[0]["block"] for group in entries})
    txs = [group[0]["tx"] for group in entries]
    calls = [("receipt", "eth_getTransactionReceipt", [tx]) for tx in txs]
    calls += [("receipt-block", "eth_getBlockByNumber", [hex(h), False]) for h in heights]
    receipts = {provider: batch(live, provider, calls) for provider in ("alchemy", "publicnode")}
    failures = {tx for index, tx in enumerate(txs)
                if any(receipts[p][i]["error"] for p in receipts for i in
                       (index, len(txs) + heights.index(entries[index][0]["block"])))}
    primary = {tx: receipts["alchemy"][i] for i, tx in enumerate(txs) if tx not in failures}
    possible_direct = [tx for tx, result in primary.items() if result["result"].get("to") in data["tokens"]]
    if possible_direct:
        batch(live, "alchemy", [("envelope", "eth_getTransactionByHash", [tx]) for tx in possible_direct])
    output = []
    for group in entries:
        tx = group[0]["tx"]
        item = {"tx": tx, "block": group[0]["block"], "tokens": sorted({r["token"] for r in group}),
                "status": "unresolved", "canonical_receipt": False, "raw": [], "classification": {},
                "registry_checked": bool(registry_state and "bindings" in registry_state)}
        try:
            require(tx not in failures, "Candidate receipt or header unavailable")
            value = primary[tx]["result"]
            peer = live.rpc("publicnode", "receipt", "eth_getTransactionReceipt", [tx])
            header = live.header("alchemy", "receipt-block", item["block"])
            independent = live.header("publicnode", "receipt-block", item["block"])
            require(rpc.equal_headers(header, independent) and
                    rpc.normalized_receipt(value) == rpc.normalized_receipt(peer["result"]),
                    "Independent candidate receipt or header disagrees")
            raw = engine.canonical_receipt_rows(live, group, wallet, data["catalog"])
            item.update(canonical_receipt=True, raw=raw,
                        receipt_rpc_ids=[primary[tx]["id"], peer["id"]], header_rpc_ids=[header["rpc_id"], independent["rpc_id"]])
            if registry_state and "bindings" in registry_state:
                bindings = {int(agent): value for agent, value in registry_state["bindings"].items()}
                [proof] = rpc.prove_receipts(live, raw, wallet, bindings, registry_state["events"], max_receipts=1)
                require(proof["independent_receipt_matches"] and proof["independent_header"], "Unverified candidate receipt")
                item.update(classification=proof["classification"], proof=proof)
                exact = [(token, p) for token, p in proof["classification"].items() if p.get("side") and p.get("same_block_pool_proof")]
                require(len(exact) <= 1, "Candidate settlement is ambiguous")
                if exact:
                    token, settlement = exact[0]
                    item.update(status=settlement["side"], token=token, usdc_raw=settlement["usdc_raw"],
                                raw_quantity=settlement["b20_raw"], log_indices=settlement["stock_log_indices"],
                                bound_agent_ids=sorted({str(agent) for row in raw for agent, opening in bindings.items()
                                    if row["log_index"] in settlement["stock_log_indices"] and
                                    rpc.position_binding(opening, registry_state["events"], agent, row) == wallet}))
            if item["status"] == "unresolved" and len(raw) == 1 and tx in possible_direct:
                envelope = live.rpc("alchemy", "envelope", "eth_getTransactionByHash", [tx], optional=True)
                require(not envelope["error"], "Candidate direct-transfer envelope unavailable")
                if direct_transfer(value, raw[0], envelope["result"]):
                    item.update(status="direct_transfer", envelope_rpc_id=envelope["id"])
        except JobLimit:
            raise
        except (ValueError, KeyError, TypeError) as error:
            item["reason"] = live.safe_error(error)
            item.update(status="unresolved", classification={})
        output.append(item)
    return output


def make_report(wallet, plan, index, registry_state, balances, candidates, catalog, *, finished):
    opened = plan["opening"]
    target = plan["target"]
    openings = balances["opening"]["values"] if balances else {}
    closings = balances["closing"]["values"] if balances else {}
    trade_items = [item for item in candidates if item["status"] in ("BUY", "SELL")]
    by_tx = {}
    inventory = []
    discovered = {row["token"] for row in index["records"]} if index else set()
    # Nonzero or missing readings carry their own row even without transfers.
    relevant = discovered | {token for values in (openings, closings) for token, amount in values.items() if amount != "0"}
    complete_candidates = bool(index) and len(candidates) == len({row["tx"] for row in index["records"]})
    for token in sorted(relevant):
        opening, closing = openings.get(token), closings.get(token)
        meta = balances["metadata"].get(token) if balances else None
        token_candidates = [item for item in candidates if token in item["tokens"]]
        row = {"token": token, "symbol": catalog[token], "opening_raw": opening, "current_raw": closing,
               "decimals": meta["decimals"] if meta else None, "inventory_status": "analysis_in_progress",
               "unknown_basis_raw": None, "cost_basis_raw": None, "display_raw": None}
        if closing is None:
            row["inventory_status"] = "current_unavailable"
        elif opening is None:
            row["inventory_status"] = "opening_unavailable"
        elif complete_candidates:
            row["inventory_status"] = "movements_unverified"
            if all(item["canonical_receipt"] for item in token_candidates):
                token_rows = [leg for item in token_candidates for leg in item["raw"] if leg["token"] == token]
                proofs = {item["tx"]: item["classification"] for item in token_candidates}
                # The token metadata is required for a displayed position, while
                # FIFO replay itself uses integer raw units, independent of scale.
                token_meta = meta or {"decimals": 0, "multiplier_wad": str(10**18)}
                try:
                    initial = seed_inventory({token: opening}, {token: token_meta}, opened["block"])
                    positions, moves = account(wallet, initial, token_rows, proofs, {token: closing}, {token: token_meta})
                    lots = positions.get(token, {}).get("lots", [])
                    unknown = sum(int(lot["raw"]) for lot in lots if lot["basis"] is None)
                    basis = sum((Fraction(lot["basis"]) for lot in lots if lot["basis"] is not None), Fraction())
                    row.update(inventory_status="reconciled_indexed", unknown_basis_raw=str(unknown),
                               cost_basis_raw=str(basis) if not unknown else None)
                    by_tx.update({move["tx"]: (move.get("realized_usdc_raw_exact"), move.get("unknown_basis_raw"))
                                  for move in moves if move["side"] == "SELL"})
                except (ValueError, KeyError, TypeError):
                    row["inventory_status"] = "balance_mismatch"
        if meta and meta["decimals"] is not None and meta["multiplier_wad"] and closing is not None:
            row["display_raw"] = str(int(closing) * int(meta["multiplier_wad"]) // 10**18)
        inventory.append(row)
    trades = [{**{k: item[k] for k in ("tx", "block", "status", "token", "usdc_raw", "raw_quantity",
                                       "bound_agent_ids", "log_indices")},
               "symbol": catalog[item["token"]],
               "realized_usdc_raw_exact": by_tx.get(item["tx"], (None, None))[0],
               "sale_unknown_basis_raw": by_tx.get(item["tx"], (None, None))[1]}
              for item in trade_items]
    prices = [Fraction(row["realized_usdc_raw_exact"]) for row in trades if row["realized_usdc_raw_exact"] is not None]
    sells = sum(row["status"] == "SELL" for row in trades)
    count = len({r["tx"] for r in index["records"]}) if index else None
    unresolved = sum(item["status"] == "unresolved" for item in candidates)
    known_open = sum(value is not None for value in openings.values())
    known_close = sum(value is not None for value in closings.values())
    reconciled = sum(row["inventory_status"] == "reconciled_indexed" for row in inventory)
    # Known-zero pairs with no indexed movements are also reconciled when
    # both discovery and transaction traversal are terminal.
    quiet = sum(openings.get(token) == closing == "0" and token not in relevant for token, closing in closings.items())
    if complete_candidates:
        reconciled += quiet
    return {"version": 1, "wallet": wallet, "from_block": opened["block"] + 1, "through_block": target["block"],
            "start_timestamp": plan["cutoff"], "target_timestamp": target["timestamp_unix"],
            "target_hash": target["hash"], "analyzed_at": datetime.now(timezone.utc).isoformat(),
            "stage_status": "finished" if finished else "in_progress", "checkpoint_advanced": False,
            "coverage": {"discovery": "indexed_terminal" if index else "unavailable",
                         "indexed_pages": {d: len(value["pages"]) for d, value in index["directions"].items()} if index else {},
                         "indexed_transfers": len(index["records"]) if index else None,
                         "registry": "known_ids_reconciled" if registry_state and "bindings" in registry_state else
                         "no_candidate_positions" if index and not index["records"] else "unavailable",
                         "candidates": count, "candidates_processed": len(candidates),
                         "canonical_receipts": sum(item["canonical_receipt"] for item in candidates),
                         "evidence_failures": sum("reason" in item for item in candidates),
                         "unresolved": unresolved, "direct_transfers": sum(item["status"] == "direct_transfer" for item in candidates),
                         "opening_available": known_open, "current_available": known_close, "catalog_size": len(catalog),
                         "inventory_reconciled": reconciled,
                         "realized": "verified_fifo_subset" if prices else "unavailable",
                         "unrealized": "trusted_prices_unavailable", "full_chain_completeness": False},
            "buys": len(trades) - sells, "sells": sells, "sales_with_basis": len(prices),
            "volume_usdc_raw": str(sum(int(row["usdc_raw"]) for row in trades)),
            "realized_usdc_raw_exact": str(sum(prices)) if prices else None, "trades": trades, "positions": inventory,
            "movements": [{k: item[k] for k in ("tx", "block", "status", "tokens", "canonical_receipt")} for item in candidates]}


def report_evidence_complete(report):
    c = report["coverage"]
    return (report["stage_status"] == "finished" and c["discovery"] == "indexed_terminal" and
            not c["evidence_failures"] and c["canonical_receipts"] == c["candidates"] and
            c["registry"] == ("known_ids_reconciled" if c["candidates"] else "no_candidate_positions"))


def replace_metadata(store, key, value):
    with store.write():
        store.db.execute("INSERT OR REPLACE INTO metadata VALUES (?,?)", (key, json.dumps(value)))
    return value


def run_report(live, store, checkpoint, data, height, steps, publication, *, retry_evidence=False):
    wallet = checkpoint["wallet"]
    require(store.metadata("versions", data["versions"]) == data["versions"], "Catalog or classifier changed during report")
    plan = store.metadata("period")
    if plan is None:
        opening, target, first, cutoff = period(live, checkpoint, height)
        plan = store.metadata("period", {"opening": opening, "target": target, "first": first, "cutoff": cutoff})
    require(height is None or plan["target"]["block"] == height, "Report job is pinned to another endpoint")
    opening, target = plan["opening"], plan["target"]
    path = publication / wallet / f"{target['block']}.json"
    if store.metadata("complete") and path.exists():
        stored = rpc.load(path)
        if not retry_evidence or report_evidence_complete(stored):
            return stored
    live.anchors(opening, target, "before-report-stage")
    index = store.metadata("index")
    if index is None:
        index = store.metadata("index", rpc.collect_wallet(live, "seven-day-wallet", wallet, opening["block"] + 1,
            target["block"], data["catalog"], 8, max_pages=24, deduplicate=True, batch_start=True))
    by_tx = defaultdict(list)
    for row in index["records"]:
        by_tx[row["tx"]].append(row)
    entries = list(by_tx.values())
    if retry_evidence and len(entries) > LIMITS["candidates"]:
        raise JobLimit("Report candidate capacity exceeded")
    balances = store.metadata("balances")
    if balances is None:
        balances = store.metadata("balances", anchored_balances(live, opening, target, wallet, data))
    registry_state = store.metadata("registry")
    if index["records"] and (registry_state is None or retry_evidence and "bindings" not in registry_state):
        try:
            registry_state = replace_metadata(store, "registry",
                registry(live, opening, target, sorted(map(int, checkpoint["bindings"])), data))
        except JobLimit:
            raise
        except (ValueError, KeyError, TypeError) as error:
            registry_state = store.metadata("registry", {"reason": live.safe_error(error)})
            # Receipt-verified ordinary transfers and holdings can survive an
            # unavailable registry. Trades still require position evidence.
    processed = []
    groups_done = 0
    cap = live.request_cap
    # Preserve room for the independent final anchor check when hitting the
    # phase HTTP limit during a candidate group.
    live.request_cap = cap - 2
    for offset, group in enumerate(chunks(entries, CANDIDATE_SLICE)):
        key = f"candidate-slice:{offset}"
        saved = store.metadata(key)
        if saved is None:
            if groups_done >= steps:
                break
            try:
                live.reserve_candidates(len(group))
                saved = store.metadata(key, verify_candidates(live, group, wallet, data, registry_state))
            except JobLimit:
                break
            groups_done += 1
        elif retry_evidence and groups_done < steps:
            needs_registry = bool(registry_state and "bindings" in registry_state)
            retry = [i for i, item in enumerate(saved) if not item["canonical_receipt"] or "reason" in item or
                     needs_registry and not item["registry_checked"]]
            if retry:
                try:
                    live.reserve_candidates(len(retry))
                    refreshed = verify_candidates(live, [group[i] for i in retry], wallet, data, registry_state)
                    for i, item in zip(retry, refreshed):
                        if item["canonical_receipt"] or not saved[i]["canonical_receipt"]:
                            saved[i] = item
                    replace_metadata(store, key, saved)
                except JobLimit:
                    pass
                groups_done += 1
        processed.extend(saved)
    live.request_cap = cap
    finished = len(processed) == len(entries)
    live.anchors(opening, target, "after-report-stage")
    report = make_report(wallet, plan, index, registry_state, balances, processed, rpc.load(unit.DATA / "b20/contracts-8453.json"),
                         finished=finished)
    folder = publication / wallet
    folder.mkdir(parents=True, exist_ok=True)
    atomic_json(folder / f"{target['block']}.json", report)
    previous = folder / "latest.json"
    old = rpc.load(previous) if previous.exists() else None
    if not old or old["through_block"] <= report["through_block"]:
        atomic_json(previous, report)
    if finished:
        store.metadata("complete", True)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("wallet", type=str.lower)
    parser.add_argument("--through-block", type=int)
    parser.add_argument("--slices", type=int, default=6)
    parser.add_argument("--diagnose", action="store_true")
    args = parser.parse_args()
    require(ADDRESS.fullmatch(args.wallet) and 1 <= args.slices <= 10 and
            (args.through_block is None or args.through_block > 0), "Invalid wallet, endpoint or slice limit")
    OUT.mkdir(exist_ok=True)
    with (OUT / ".run.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        cohort = {state["wallet"]: state for state in worker.seed()}
        require(args.wallet in cohort, "No audited eligible checkpoint for wallet")
        checkpoint = cohort[args.wallet]
        data = unit.input_data()
        slot = "diagnostic" if args.diagnose else str(args.through_block or "current")
        if args.diagnose:
            require(args.wallet == rpc.PANDA, "Diagnostic evidence belongs to the Phase 4C wallet")
            if (OUT / "diagnosis.json").exists():
                print((OUT / "diagnosis.json").read_text(), end="")
                return
        filename = OUT / f"{args.wallet}-{slot}.sqlite"
        store, job_id = open_meter(filename, checkpoint)
        live = ReportIO(store, job_id)
        start = time.monotonic()
        first = live.n + 1
        status = "failed"
        try:
            if args.diagnose:
                result = diagnose(live, checkpoint, data)
                atomic_json(OUT / "diagnosis.json", result)
                status = "diagnosed"
            else:
                result = run_report(live, store, checkpoint, data, args.through_block, args.slices, OUT / "reports")
                status = result["stage_status"]
            print(json.dumps(result, indent=2))
        finally:
            live.close()
            store.db.close()
            path = OUT / "invocations.json"
            runs = rpc.load(path) if path.exists() else []
            runs.append({"wallet": args.wallet, "slot": slot, "status": status, "first_request": first,
                         "last_request": live.n, "usage": rpc_metrics(first, live.n),
                         "wall_seconds": round(time.monotonic() - start, 4)})
            atomic_json(path, runs)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, TypeError, OSError, TimeoutError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
