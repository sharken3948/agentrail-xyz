"""Meter one wallet's capacity without changing the authoritative checkpoints."""
from collections import Counter
import fcntl
from functools import partial
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import sqlite3
import sys
import time

from wallet_baseline_analysis import ZERO, require
from wallet_refresh_capacity import MAX_UNIT_BLOCKS, paired_finalized, read_registry
from wallet_refresh_engine import digest, seed_inventory

spec = spec_from_file_location("capacity_worker", Path(__file__).with_name("wallet-refresh-worker.py"))
worker = module_from_spec(spec)
spec.loader.exec_module(worker)
engine, rpc, unit = worker.engine, worker.engine.rpc, worker.engine.unit
OUT = unit.DATA / "wallet-refresh-phase4c"
WALLET = rpc.PANDA
RPC_CAP = 147
LIMITS = {**engine.LIMITS, "requests": RPC_CAP, "methods": 600, "candidates": 48,
          "response_bytes": 12_000_000, "elapsed_ms": 230_000}


class IO(engine.TargetedIO):
    output = OUT
    request_cap = RPC_CAP

    def finalized(self):
        return paired_finalized(self)


class CapacityStore(engine.TargetedStore):
    unit_size = MAX_UNIT_BLOCKS
    source = "phase4c-benchmark"


def save(name, value):
    dest = OUT / name
    temporary = dest.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, indent=2) + "\n")
    temporary.replace(dest)


def totals(folder, start, end):
    rows = rpc.jsonl(folder / "rpc-evidence.jsonl")
    attempts = [r for r in rows if r["phase"] == "attempt" and start <= r["id"] <= end]
    results = [r for r in rows if r["phase"] == "result" and start <= r["id"] <= end]
    methods = {provider: Counter(call["method"] for r in attempts if r["provider"] == provider for call in r["calls"])
               for provider in ("alchemy", "publicnode")}
    return {"http_attempts": len(attempts), "successful_http": sum(r["status"] == 200 for r in results),
            "responses": sum(r["status"] is not None for r in results),
            "rpc_methods": sum(map(sum, (counts.values() for counts in methods.values()))),
            "method_counts": methods, "response_bytes": sum(r["response_bytes"] for r in results),
            "estimated_alchemy_cu": sum(rpc.COSTS[m] * n for m, n in methods["alchemy"].items()),
            "rpc_seconds": round(sum(r["elapsed_ms"] for r in results) / 1000, 3)}


def anchored_time(live, reference, seconds, head, *, rates):
    # Use observed endpoint density only to propose heights. Prove the actual
    # timestamp on both providers and record any extra elapsed seconds.
    goal = reference["timestamp_unix"] + seconds
    offset = round(seconds * rates)
    height = min(head["block"], reference["block"] + offset)
    for _ in range(5):
        at = live.target(height)
        difference = at["timestamp_unix"] - goal
        if (seconds > 0 and 0 <= difference <= 1) or (seconds < 0 and -1 <= difference <= 0):
            return at
        adjustment = round(-difference * rates)
        if difference == 0:
            return at
        if abs(difference) == 1 and (seconds > 0 and difference < 0 or seconds < 0 and difference > 0):
            adjustment += 1 if adjustment > 0 else -1
        next_height = min(head["block"], height + adjustment)
        require(next_height != height, "Requested time is beyond the finalized head")
        height = next_height
    raise ValueError("Timestamp search did not establish the requested window")


def find_job(store, checkpoint, span):
    store.seed(checkpoint)
    job_id = digest([checkpoint["wallet"], 0, checkpoint["header"]["block"] + span])
    if store.job(job_id) is None:
        store.create_job(checkpoint["wallet"], span, LIMITS)
    return job_id


def archive_opening(live, checkpoint, at, data):
    live.prefetch_identity(at, data["registry_trust"])
    identity = unit.registry_identity(live, at, data["registry_trust"])
    known = sorted(map(int, checkpoint["bindings"]))
    relations, ids = rpc.read_relationships(live, at, known)
    require(all(relation["owner"] not in (None, ZERO) and relation["agent_wallet"] is not None
                for relation in relations.values()), "Archived known relationships unavailable")
    bindings = {agent: relation["agent_wallet"] for agent, relation in relations.items()}
    require(checkpoint["wallet"] in bindings.values(), "The selected wallet lacked a known binding at this opening")
    balances, balance_refs = rpc.read_balances(live, at, checkpoint["wallet"], data["tokens"], group_size=len(data["tokens"]))
    unavailable = [token for token, amount in balances.items() if amount is None]
    require(not unavailable, f"{len(unavailable)} catalog balances unavailable at the archived opening")
    held = [token for token, amount in balances.items() if amount != "0"]
    metadata, meta = unit.token_metadata(live, at, held)
    evidence = {"opening_state_only": True, "registry_contract": identity, "binding_rpc_ids": ids,
                "balance_rpc_ids": balance_refs, "metadata_rpc_ids": meta, "catalog_balance_count": len(balances)}
    return unit.state_for(checkpoint["wallet"], at, bindings, seed_inventory(balances, metadata, at["block"]),
                          data, "phase4c-scratch-opening", evidence)


def measure(name, checkpoint, target, data, *, unit_size, slices, cap):
    path = OUT / f"{name}.sqlite"
    store = CapacityStore(path)
    store.unit_size = unit_size
    span = target["block"] - checkpoint["header"]["block"]
    report = None
    started = time.monotonic()
    times = []
    try:
        job_id = find_job(store, checkpoint, span)
        if store.job(job_id)["requested_header"] is None:
            store.pin(job_id, target)
        store.db.close()
        for _ in range(slices):
            store = CapacityStore(path)
            store.unit_size = unit_size
            live = IO(store, job_id)
            live.request_cap = cap
            then = time.monotonic()
            try:
                def analyze(state, end):
                    updated, result = engine.analyze_interval(live, state, end, data, max_blocks=MAX_UNIT_BLOCKS,
                        batch_index=True, registry_reader=partial(read_registry, topics=rpc.registry_topics))
                    result["evidence"]["rpc_namespace"] = f"{OUT.name}/rpc-evidence.jsonl"
                    updated["evidence"] = result["evidence"]
                    return updated, result

                report = engine.run_job(store, job_id, live, analyze, max_units=1)
                latest_state = store.current(checkpoint["wallet"])["state"]
                times.append({"seconds": round(time.monotonic() - then, 4), "status": report["status"],
                              "verified_through": report["latest_verified"]["block"], "last_rpc_id": live.n})
            finally:
                live.close()
                store.db.close()
            if report["status"] not in ("running", "retryable") or live.n >= cap:
                break
    finally:
        store.db.close()
    report["invocations"] = times
    report["wall_seconds"] = round(time.monotonic() - started, 4)
    report["opening_provenance"] = checkpoint["source"]
    report["opening_evidence"] = checkpoint["evidence"]
    report["final_scratch_state"] = latest_state
    return report


def check_seven_day_opening(store, job_id, checkpoint, data):
    path = OUT / "seven-day-opening.json"
    if path.exists():
        return
    plan = rpc.load(OUT / "plan.json")
    at = plan["cases"]["seven-days"]["opening"]
    store.resume(job_id)
    live = IO(store, job_id)
    first, started = live.n + 1, time.monotonic()
    result = {"opening": at, "full_interval_verified": False}
    try:
        state = archive_opening(live, checkpoint, at, data)
        result.update(status="opening_reconciled", opening_evidence=state["evidence"], inventory=state["inventory"])
    except (ValueError, KeyError, TimeoutError) as error:
        result.update(status="opening_unavailable", reason=live.safe_error(error))
    finally:
        live.close()
    result.update(usage=totals(OUT, first, live.n), wall_seconds=round(time.monotonic() - started, 4))
    save(path.name, result)
    save("rpc-usage.json", totals(OUT, 1, live.n))
    print("seven-day-opening", result["status"], result["usage"]["http_attempts"], flush=True)


def main():
    require(sys.argv[1:] in ([], ["--seven-day-opening"]), "Unknown validation option")
    OUT.mkdir(exist_ok=True)
    with (OUT / ".run.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        data = unit.input_data()
        checkpoint = next(state for state in worker.seed() if state["wallet"] == WALLET)
        store = CapacityStore(OUT / "planning.sqlite")
        job_id = find_job(store, checkpoint, 1)
        if sys.argv[1:]:
            try:
                check_seven_day_opening(store, job_id, checkpoint, data)
            finally:
                store.db.close()
            return
        if all((OUT / name).exists() for name in ("one-hour.json", "one-day.json", "seven-days.json")):
            store.db.close()
            print("Benchmark evidence already exists.", flush=True)
            return
        store.resume(job_id)
        live = IO(store, job_id)
        try:
            head = live.finalized()
            base = live.target(checkpoint["header"]["block"])
            require(base["hash"] == checkpoint["header"]["hash"], "Opening checkpoint changed")
            rate = (head["block"] - base["block"]) / (head["timestamp_unix"] - base["timestamp_unix"])
            require(1 <= rate <= 10, "Unexpected endpoint block density")
            target = anchored_time(live, base, 3600, head, rates=rate)
            plan = {"wallet": WALLET, "catalog_sha256": data["versions"]["catalog_sha256"],
                    "finalized_bound": head, "common_end": target, "blocks_per_second_observed": rate,
                    "cases": {"one-hour": {"opening": base, "requested_seconds": 3600}}}
            for window, duration in (("one-day", 86_400), ("seven-days", 604_800)):
                at = anchored_time(live, target, -duration, head, rates=rate)
                plan["cases"][window] = {"opening": at, "requested_seconds": duration}
            save("plan.json", plan)
            save("planning-usage.json", totals(OUT, 1, live.n))
        finally:
            live.close()
            store.db.close()

        def last_request():
            return sum(r["phase"] == "attempt" for r in rpc.jsonl(OUT / "rpc-evidence.jsonl"))

        for name, unit_size, slices, cap in (("one-hour", 9_000, 3, 64), ("one-day", MAX_UNIT_BLOCKS, 6, 134)):
            first = last_request() + 1
            started = time.monotonic()
            opening = checkpoint
            try:
                if name != "one-hour":
                    store = CapacityStore(OUT / "planning.sqlite")
                    store.resume(job_id)
                    live = IO(store, job_id)
                    live.request_cap = cap
                    try:
                        opening = archive_opening(live, checkpoint, plan["cases"][name]["opening"], data)
                    finally:
                        live.close()
                        store.db.close()
                report = measure(name, opening, target, data, unit_size=unit_size, slices=slices, cap=cap)
            except (ValueError, KeyError, TimeoutError) as error:
                report = {"status": "failed_preflight", "reason": str(error)}
            report.update(usage=totals(OUT, first, last_request()), first_request=first, last_request=last_request(),
                          elapsed_seconds=round(time.monotonic() - started, 4))
            save(f"{name}.json", report)
            print(name, report["status"], report["usage"]["http_attempts"], flush=True)

        first = last_request() + 1
        started = time.monotonic()
        store = CapacityStore(OUT / "planning.sqlite")
        store.resume(job_id)
        live = IO(store, job_id)
        at = plan["cases"]["seven-days"]["opening"]
        result = {"status": "discovery_only", "requested_seconds": 604_800, "from_block": at["block"] + 1,
                  "through_block": target["block"], "verified_through": None}
        try:
            indexed = rpc.collect_wallet(live, "seven-day-index-probe", WALLET, at["block"] + 1, target["block"],
                                         data["catalog"], 4, max_pages=12, deduplicate=True, batch_start=True)
            result.update(directions=indexed["directions"], indexed_transfers=len(indexed["records"]),
                          indexed_candidates=len({row["tx"] for row in indexed["records"]}))
        except (ValueError, KeyError, TimeoutError) as error:
            result.update(status="incomplete_discovery", reason=live.safe_error(error))
        finally:
            live.close()
            store.db.close()
        result.update(usage=totals(OUT, first, last_request()), first_request=first, last_request=last_request(),
                      wall_seconds=round(time.monotonic() - started, 4))
        save("seven-days.json", result)
        save("rpc-usage.json", totals(OUT, 1, last_request()))
        print("seven-days", result["status"], result["usage"]["http_attempts"], flush=True)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, TimeoutError, OSError, sqlite3.Error) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
