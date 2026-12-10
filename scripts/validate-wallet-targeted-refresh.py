"""Recheck two archived wallet intervals with live RPC and a one-row page size."""
from collections import Counter
import fcntl
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import time

from wallet_baseline_analysis import ZERO, require
from wallet_refresh_engine import seed_inventory

spec = spec_from_file_location("targeted_refresh", Path(__file__).with_name("run-wallet-targeted-refresh.py"))
refresh = module_from_spec(spec)
spec.loader.exec_module(refresh)
rpc, unit, out = refresh.rpc, refresh.unit, refresh.OUT
CASES = [(rpc.PANDA, *rpc.FIXTURE), ("0x8e525bfce1ef40aa8075ef64e45421b5855c8909", 61333487, 61333833)]


def validate(wallet, lo, hi, store, data, archive):
    started = time.monotonic()
    current = store.current(wallet)["state"]
    job = store.create_job(wallet, hi - lo + 1, refresh.LIMITS)
    live = refresh.TargetedIO(store, job["id"])
    first = live.n + 1
    report = {"wallet": wallet, "interval": [lo, hi], "job_id": job["id"], "first_request": first}
    archived = [r for r in archive if lo <= r["block"] <= hi and wallet in (r["src"], r["dst"])]
    balance_tokens = sorted({r["token"] for r in archived})
    try:
        require(live.finalized()["block"] >= hi, "Historical interval is not finalized")
        base, target = (live.target(height) for height in (lo - 1, hi))
        live.prefetch_identity(base, data["registry_trust"])
        unit.registry_identity(live, base, data["registry_trust"])
        known = [int(i) for i in current["bindings"]]
        relations, binding_refs = rpc.read_relationships(live, base, known)
        bindings = {i: rel["agent_wallet"] for i, rel in relations.items()
                    if rel["owner"] not in (None, ZERO)}
        require(wallet in bindings.values(), "Archived opening wallet binding unavailable")
        balances, balance_refs = rpc.read_balances(live, base, wallet, balance_tokens)
        held = [token for token, value in balances.items() if value not in (None, "0")]
        metadata, metadata_refs = unit.token_metadata(live, base, held)
        state = unit.state_for(wallet, base, bindings, seed_inventory(balances, metadata, base["block"]),
                               data, "historical_validation")
        updated, result = refresh.analyze_interval(live, state, target, data, page_size=1,
                                                   balance_tokens=balance_tokens)
        observed = {(r["tx"], r["log_index"]) for r in result["raw_transfers"]}
        require(observed == {(r["transaction_hash"], r["index"]) for r in archived},
                "Wallet transfer positions differ from the archived fixture")
        report.update(status="complete", opening_evidence={"balance_refs": balance_refs,
                      "binding_refs": binding_refs, "metadata_refs": metadata_refs},
                      opening_nonzero={t: b for t, b in balances.items() if b != "0"},
                      closing_inventory=updated["inventory"], archive_transfer_count=len(archived), result=result)
    except (ValueError, KeyError, TimeoutError) as exc:
        report.update(status="failed", reason=live.safe_error(exc))
    finally:
        try:
            live.finish()
        except refresh.driver.JobLimit as exc:
            report.update(status="failed", reason=live.safe_error(exc))
        finally:
            live.close()
    report.update(last_request=live.n, usage=store.job(job["id"])["usage"],
                  wall_seconds=round(time.monotonic() - started, 4))
    return report


def main():
    out.mkdir(exist_ok=True)
    with (out / ".run.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        data = unit.input_data()
        archive = rpc.jsonl(unit.DATA / "trading-performance/local_b20_wallet_inventory_flows.jsonl")
        with TemporaryDirectory(prefix="agentrail-historical-") as tmp:
            store = refresh.open_store(Path(tmp))
            try:
                results = [validate(*case, store, data, archive) for case in CASES]
            finally:
                store.db.close()
        (out / "historical-rpc-validation.json").write_text(json.dumps({
            "mode": "live RPC against archived intervals; historical checkpoints are read-only",
            "page_size": 1, "balance_scope": "Canonical balance reads for the archived fixture's observed tokens. "
            "Transfer queries still use the full 435-contract catalog.",
            "status_counts": Counter(r["status"] for r in results), "cases": results,
        }, indent=2) + "\n")
    return 0 if all(r["status"] == "complete" for r in results) else 2


if __name__ == "__main__":
    raise SystemExit(main())
