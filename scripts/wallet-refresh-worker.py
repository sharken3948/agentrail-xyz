"""Private bridge to the Phase 3D engine for the durable web refresh worker."""
import fcntl
from fractions import Fraction
from functools import partial
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import re
import sqlite3
import sys

from wallet_baseline_analysis import require
from wallet_refresh_capacity import paired_finalized, read_registry
from wallet_refresh_engine import CheckpointMismatch, digest, validate_state

spec = spec_from_file_location("targeted_refresh", Path(__file__).with_name("run-wallet-targeted-refresh.py"))
engine = module_from_spec(spec)
spec.loader.exec_module(engine)
SPAN = 120
HOUR_TRIAL_SPAN = 18_000
HOUR_UNIT = 9_000
LIMITS = {**engine.LIMITS, "requests": 80, "methods": 240, "candidates": 24,
          "response_bytes": 5_000_000, "elapsed_ms": 60_000}
HOUR_LIMITS = {**LIMITS, "elapsed_ms": 150_000}


def seed():
    source = engine.rpc.verified_phase("wallet-refresh-phase3d") / "state.sqlite"
    db = sqlite3.connect(source.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)
    try:
        states = [json.loads(state) for state, in db.execute("""
            SELECT state FROM wallets JOIN checkpoints USING (wallet, revision)
            WHERE status = 'eligible' ORDER BY wallet
        """)]
        require(len(states) == 87, "Unexpected checkpoint cohort")
        for state in states:
            validate_state(state)
        return states
    finally:
        db.close()


def open_job(folder, filename, checkpoint, span, extended=False):
    store = engine.TargetedStore(folder / filename)
    if extended:
        store.unit_size = HOUR_UNIT
    try:
        store.seed(checkpoint)
        opening = store.checkpoint_header(checkpoint["wallet"], 0)
        require(opening == checkpoint["header"], "Worker opening checkpoint changed")
        job_id = digest([checkpoint["wallet"], 0, checkpoint["header"]["block"] + span])
        if not store.job(job_id):
            store.create_job(checkpoint["wallet"], span, HOUR_LIMITS if extended else LIMITS)
        return store, job_id
    except BaseException:
        store.db.close()
        raise


def transport(store, job_id, folder, extended=False):
    class IO(engine.TargetedIO):
        output = folder
        request_cap = 90

        def finalized(self):
            return paired_finalized(self) if extended else super().finalized()
    return IO(store, job_id)


def pin(folder, checkpoint, maximum=SPAN):
    extended = maximum == HOUR_TRIAL_SPAN
    store, job_id = open_job(folder, "pin.sqlite", checkpoint, maximum, extended)
    live = None
    try:
        store.resume(job_id)
        live = transport(store, job_id, folder, extended)
        base = checkpoint["header"]
        head = live.finalized()["block"]
        height = min(base["block"] + maximum, head)
        require(height > base["block"], "No later finalized block available")
        headers = live.paired_headers([base["block"], height], "hosted-quote")["alchemy"]
        if headers[base["block"]]["hash"] != base["hash"]:
            raise CheckpointMismatch("Opening checkpoint is no longer canonical")
        live.finish()
        return headers[height]
    finally:
        if live:
            live.close()
        store.db.close()


def execute(folder, claim):
    checkpoint, target = claim["checkpoint"], claim["job"]["target"]
    span = target["block"] - checkpoint["header"]["block"]
    maximum = claim["job"].get("maxBlocks", SPAN)
    require(maximum in (SPAN, HOUR_TRIAL_SPAN) and 1 <= span <= maximum, "Job span outside bounds")
    extended = maximum == HOUR_TRIAL_SPAN
    store, job_id = open_job(folder, "execution.sqlite", checkpoint, span, extended)
    live = None
    try:
        job = store.job(job_id)
        if job["requested_header"] is None:
            store.pin(job_id, target)
        else:
            require(job["requested_header"] == target, "Worker target checkpoint changed")
        live = transport(store, job_id, folder, extended)
        data = engine.unit.input_data()

        def analyze(state, goal):
            options = {"max_blocks": HOUR_UNIT, "batch_index": True,
                       "registry_reader": partial(read_registry, topics=engine.rpc.registry_topics)} if extended else {}
            updated, result = engine.analyze_interval(live, state, goal, data, **options)
            result["evidence"]["rpc_namespace"] = f"{folder.name}/rpc-evidence.jsonl"
            updated["evidence"] = result["evidence"]
            return updated, result

        report = engine.run_job(store, job_id, live, analyze, max_units=1 if extended else None)
        through = report["latest_verified"]["block"]
        current = store.current(checkpoint["wallet"])
        if report["status"] != "complete":
            if current["status"] == "quarantined":
                return {"kind": "failed", "through": through, "reason": "canonical"}
            if report["status"] == "limit_reached":
                return {"kind": "failed", "through": through, "reason": "budget"}
            if report["status"] == "blocked":
                return {"kind": "failed", "through": through, "reason": "incomplete"}
            if report["status"] == "running" and through > claim["job"]["verifiedThrough"]:
                return {"kind": "progress", "through": through}
            return {"kind": "retry", "through": through,
                    "reason": "incomplete" if through > checkpoint["header"]["block"] else "unavailable"}

        require(through == target["block"] and len(report["batches"]) > 0 and
                current["state"]["header"]["hash"] == target["hash"], "Published target mismatch")
        trades = []
        moves = [row for batch in report["batches"] for row in batch["transfers"] if row["side"]]
        realized = {(row["tx"], row["token"]): row.get("realized_usdc_raw_exact") for row in moves}
        for batch in report["batches"]:
            for transaction in batch["transactions"]:
                proofs = [(token, proof) for token, proof in transaction["classification"].items()
                          if proof.get("side") and proof.get("same_block_pool_proof")]
                require(len(proofs) <= 1, "Ambiguous verified settlement")
                for token, proof in proofs:
                    trades.append({"hash": transaction["tx"], "block": transaction["block"], "token": token,
                                   "side": proof["side"], "settledUsdcRaw": proof["usdc_raw"],
                                   "realizedRaw": realized.get((transaction["tx"], token))})
        priced = [Fraction(row["realized_usdc_raw_exact"]) for row in moves
                  if row.get("realized_usdc_raw_exact") is not None]
        totals = {"buys": sum(trade["side"] == "BUY" for trade in trades),
                  "sells": sum(trade["side"] == "SELL" for trade in trades),
                  "pricedSales": len(priced), "volumeRaw": str(sum(int(trade["settledUsdcRaw"]) for trade in trades)),
                  "realizedRaw": str(sum(priced)) if priced else None}
        return {"kind": "complete", "checkpoint": current["state"], "totals": totals, "trades": trades}
    finally:
        if live:
            live.close()
        store.db.close()


def main():
    if sys.argv[1:] == ["seed"]:
        print(json.dumps(seed(), separators=(",", ":")))
        return
    require(len(sys.argv) == 2, "Expected a private worker data path")
    claim = json.load(sys.stdin)
    job_id = claim["job"]["id"]
    require(re.fullmatch(r"[0-9a-f-]{36}", job_id) is not None, "Invalid worker job identifier")
    validate_state(claim["checkpoint"])
    require(claim["checkpoint"]["wallet"] == claim["job"]["wallet"], "Worker wallet mismatch")
    folder = Path(sys.argv[1]) / job_id
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    opening = claim["checkpoint"]["header"]["block"]
    try:
        with (folder / ".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if claim["action"] == "pin":
                maximum = claim["job"].get("maxBlocks", SPAN)
                require(maximum in (SPAN, HOUR_TRIAL_SPAN), "Unsupported refresh scope")
                result = pin(folder, claim["checkpoint"], maximum)
            elif claim["action"] == "execute":
                result = execute(folder, claim)
            else:
                raise ValueError("Invalid worker action")
    except CheckpointMismatch:
        result = {"kind": "failed", "through": opening, "reason": "canonical"}
    except engine.driver.JobLimit:
        result = {"kind": "failed", "through": opening, "reason": "budget"}
    except (ValueError, KeyError, OSError, TimeoutError, sqlite3.Error):
        result = {"kind": "retry", "through": opening, "reason": "unavailable"}
    print(json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    main()
