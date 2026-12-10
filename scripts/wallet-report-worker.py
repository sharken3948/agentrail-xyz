"""Durable payment worker adapter for the existing seven-day report analyzer."""
import fcntl
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import re
import resource
import sqlite3
import sys
import time

from wallet_baseline_analysis import require
from wallet_refresh_engine import CheckpointMismatch, validate_state
from wallet_refresh_jobs import JobLimit

spec = spec_from_file_location("wallet_analysis", Path(__file__).with_name("run-wallet-analysis.py"))
analysis = module_from_spec(spec)
spec.loader.exec_module(analysis)
FIXTURE_TARGET = 63_553_821


class ReplayIO(analysis.ReportIO):
    """Replay recorded RPC responses by exact provider, method, and parameters."""

    def __init__(self, store, job_id):
        fixture = analysis.rpc.verified_phase("wallet-refresh-phase4d")
        self.responses = {
            self.cache_key(row["provider"], call["method"], call["params"]): call
            for row in analysis.rpc.jsonl(fixture / "rpc-evidence.jsonl")
            if row["phase"] == "result" and 15 <= row["id"] <= 119
            for call in row["calls"]
        }
        self.store, self.job_id = store, job_id
        self.cached, self.connections = {}, {}
        self.urls = {"alchemy": None, "publicnode": None}
        self.n = store.job(job_id)["usage"]["requests"]
        self.sample = time.monotonic()

    def safe_error(self, error):
        return str(error)

    def request(self, provider, calls):
        if self.n >= self.request_cap:
            raise JobLimit("Report request cap reached")
        self.finish()
        self.n += 1
        results = []
        for i, (label, method, params) in enumerate(calls):
            row = self.responses.get(self.cache_key(provider, method, params))
            require(row is not None, f"No recorded fixture response for {provider}/{label}/{method}")
            results.append({**row, "id": f"{self.n}:{i}", "label": label})
        self.store.charge(self.job_id, {
            "requests": 1, "methods": len(calls), "response_bytes": len(json.dumps(results)),
            "alchemy_cu": sum(analysis.rpc.COSTS[method] for _, method, _ in calls) if provider == "alchemy" else 0,
        })
        return results


def offer_period(plan, fixture):
    return {
        "opening": {key: plan["opening"][key] for key in ("block", "hash")},
        "target": {key: plan["target"][key] for key in ("block", "hash")},
        "cutoff": plan["cutoff"], "targetTime": plan["target"]["timestamp_unix"],
        "source": "historical-fixture" if fixture else "base",
    }


def run(folder, claim, fixture):
    job, checkpoint = claim["job"], claim["checkpoint"]
    if fixture:
        require(checkpoint["wallet"] == analysis.rpc.PANDA, "Wallet is outside the historical replay fixture")
    store, meter = analysis.open_meter(folder / "report.sqlite", checkpoint)
    live = None
    try:
        class LiveIO(analysis.ReportIO):
            output = folder

        before = store.job(meter)["usage"]
        live = (ReplayIO if fixture else LiveIO)(store, meter)
        if claim["action"] == "pin":
            plan = store.metadata("period")
            if plan is None:
                opening, target, first, cutoff = analysis.period(live, checkpoint, FIXTURE_TARGET if fixture else None)
                plan = store.metadata("period", {"opening": opening, "target": target, "first": first, "cutoff": cutoff})
            result = {"kind": "report-pin", "period": offer_period(plan, fixture)}
        else:
            plan = store.metadata("period")
            require(claim["action"] == "execute" and job.get("payer") and plan and
                    job["period"] == offer_period(plan, fixture), "Report execution does not match the paid quote")
            report = analysis.run_report(live, store, checkpoint, analysis.unit.input_data(),
                                         plan["target"]["block"], 3, folder / "reports", retry_evidence=True)
            result = {"kind": "report-stage", "report": report}
        live.finish()
        after = store.job(meter)["usage"]
        result["metrics"] = {"mode": "historical-replay" if fixture else "provider",
                             **{key: after[key] - value for key, value in before.items()}}
        return result
    finally:
        if live:
            live.close()
        store.db.close()


def main():
    require(len(sys.argv) in (2, 3) and sys.argv[2:] in ([], ["historical-fixture"]), "Invalid report worker arguments")
    claim = json.load(sys.stdin)
    job, checkpoint = claim["job"], claim["checkpoint"]
    validate_state(checkpoint)
    require(bool(job.get("reportTerms")) and job["wallet"] == checkpoint["wallet"] and
            re.fullmatch(r"[a-f0-9-]{36}", job["id"]), "Invalid report job")
    folder = Path(sys.argv[1]) / job["id"]
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    through = checkpoint["header"]["block"]
    started = time.monotonic()
    try:
        with (folder / ".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = run(folder, claim, len(sys.argv) == 3)
    except CheckpointMismatch:
        result = {"kind": "failed", "through": through, "reason": "canonical"}
    except JobLimit:
        result = {"kind": "failed", "through": through, "reason": "budget"}
    except (ValueError, TypeError, KeyError, OSError, sqlite3.Error) as error:
        if len(sys.argv) == 3:
            print(f"Historical report replay failed: {error}", file=sys.stderr)
        result = {"kind": "retry", "through": through, "reason": "unavailable"}
    result["workerWallMs"] = round((time.monotonic() - started) * 1000, 2)
    usage = resource.getrusage(resource.RUSAGE_SELF)
    result["workerCpuMs"] = round((usage.ru_utime + usage.ru_stime) * 1000, 2)
    result["workerMaxRssKiB"] = usage.ru_maxrss
    print(json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    main()
