"""Durable budgets and contiguous job progress for the local wallet refresh."""
import json

from wallet_baseline_analysis import require
from wallet_refresh_engine import MAX_BLOCKS, Store, digest, encoded


class JobLimit(ValueError):
    pass


class DenseInterval(ValueError):
    pass


class JobStore(Store):
    unit_size = MAX_BLOCKS
    source = "phase3c-shadow"

    def __init__(self, path):
        super().__init__(path)
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS refresh_jobs (
                id TEXT PRIMARY KEY, wallet TEXT NOT NULL REFERENCES wallets(wallet),
                initial_revision INTEGER NOT NULL, revision INTEGER NOT NULL,
                requested_block INTEGER NOT NULL, requested_header TEXT,
                status TEXT NOT NULL, reason TEXT, limits TEXT NOT NULL, usage TEXT NOT NULL,
                unit_size INTEGER NOT NULL, reservation TEXT
            );
            CREATE UNIQUE INDEX IF NOT EXISTS one_active_refresh_job
                ON refresh_jobs(wallet) WHERE status IN ('running','retryable','waiting_finality');
            CREATE TABLE IF NOT EXISTS refresh_job_units (
                job_id TEXT NOT NULL REFERENCES refresh_jobs(id),
                revision INTEGER NOT NULL, run_id TEXT NOT NULL UNIQUE REFERENCES runs(id),
                PRIMARY KEY(job_id,revision)
            );
        """)

    def job(self, job_id):
        row = self.db.execute("""
            SELECT id,wallet,initial_revision,revision,requested_block,requested_header,status,
                   reason,limits,usage,unit_size,reservation FROM refresh_jobs WHERE id=?
        """, (job_id,)).fetchone()
        if row is None:
            return None
        keys = ("id","wallet","initial_revision","revision","requested_block","requested_header",
                "status","reason","limits","usage","unit_size","reservation")
        job = dict(zip(keys,row))
        for key in ("limits","usage","reservation","requested_header"):
            job[key] = json.loads(job[key]) if job[key] else None
        return job

    def create_job(self, wallet, blocks, limits):
        with self.write():
            current = self.current(wallet)
            require(current and current["status"]=="eligible","Wallet has no eligible checkpoint")
            existing = self.db.execute("""SELECT id FROM refresh_jobs WHERE wallet=?
                AND status IN ('running','retryable','waiting_finality')""",(wallet,)).fetchone()
            require(existing is None,"This wallet already has an active job, resume it by ID")
            revision = current["revision"]
            target = current["state"]["header"]["block"] + blocks
            job_id = digest([wallet, revision, target])
            require(self.job(job_id) is None,"This job already exists")
            spent = dict.fromkeys(("requests","methods","response_bytes","elapsed_ms","candidates","alchemy_cu"),0)
            self.db.execute("INSERT INTO refresh_jobs VALUES (?,?,?,?,?,NULL,'running',NULL,?,?,?,NULL)",
                            (job_id,wallet,revision,revision,target,encoded(limits),encoded(spent),self.unit_size))
        return self.job(job_id)

    def pin(self, job_id, header):
        with self.write():
            job = self.job(job_id)
            require(job["status"]=="running" and header["block"]==job["requested_block"],"Job pin changed")
            prior = job["requested_header"]
            require(prior is None or header["hash"]==prior["hash"],"Requested target hash changed")
            if prior is None:
                self.db.execute("UPDATE refresh_jobs SET requested_header=? WHERE id=?",(encoded(header),job_id))

    def resume(self, job_id):
        with self.write():
            job = self.job(job_id)
            require(job is not None,"Unknown job")
            if job["status"] not in ("running","retryable","waiting_finality"):
                return job
            current = self.current(job["wallet"])
            require(current["status"]=="eligible" and current["revision"]==job["revision"],"Job checkpoint changed")
            # An interrupted request may have reached the provider. Its already
            # charged reservation remains spent when resuming.
            self.db.execute("UPDATE refresh_jobs SET status='running',reason=NULL,reservation=NULL WHERE id=?",(job_id,))
            return self.job(job_id)

    def stop(self, job_id, status, reason):
        with self.write():
            self.db.execute("UPDATE refresh_jobs SET status=?,reason=? WHERE id=? AND status='running'",
                            (status,reason,job_id))

    def charge(self, job_id, amounts, reserve=None, settle=False):
        with self.write():
            job = self.job(job_id)
            require(job["status"]=="running","Inactive wallet refresh job")
            require(bool(job["reservation"])==settle,"Unexpected outstanding RPC reservation")
            usage = job["usage"]
            for key, amount in amounts.items():
                usage[key] += amount
                if key in job["limits"] and usage[key] > job["limits"][key]:
                    raise JobLimit(f"Job {key} limit reached")
                require(usage[key]>=0,"Invalid budget adjustment")
            self.db.execute("UPDATE refresh_jobs SET usage=?,reservation=? WHERE id=?",
                            (encoded(usage),encoded(reserve) if reserve else None,job_id))

    def shrink(self, job_id, run_id, attempted):
        with self.write():
            job = self.job(job_id)
            require(job["status"]=="running" and attempted>1,"Cannot shorten a single block")
            self.db.execute("UPDATE runs SET status='superseded',error='Dense unit shortened' WHERE id=? AND status='running'",
                            (run_id,))
            self.db.execute("UPDATE refresh_jobs SET unit_size=? WHERE id=?",(max(1,attempted//2),job_id))

    def commit_unit(self, job_id, run_id, state, result):
        def publish(new_revision):
            job = self.job(job_id)
            height = state["header"]["block"]
            requested = job["requested_header"]
            require(job["status"]=="running" and not job["reservation"] and new_revision==job["revision"]+1
                    and state["wallet"]==job["wallet"] and requested and height<=job["requested_block"],
                    "Unit is outside the pinned job")
            complete = height==job["requested_block"]
            require(not complete or state["header"]["hash"]==requested["hash"],"Final job target hash changed")
            self.db.execute("INSERT INTO refresh_job_units VALUES (?,?,?)",(job_id,new_revision,run_id))
            eligible = self.current(job["wallet"])["status"]=="eligible"
            status = "complete" if complete else "running" if eligible else "blocked"
            reason = "No known agent binds to the wallet at this checkpoint" if status=="blocked" else None
            self.db.execute("UPDATE refresh_jobs SET revision=?,status=?,reason=? WHERE id=?",
                            (new_revision,status,reason,job_id))

        return self.commit(run_id,state,result,on_commit=publish,max_blocks=self.unit_size)

    def report(self, job_id):
        job = self.job(job_id)
        require(job is not None,"Unknown job")
        job["initial_header"] = self.checkpoint_header(job["wallet"],job["initial_revision"])
        job["latest_verified"] = self.checkpoint_header(job["wallet"],job["revision"])
        job["batches"] = [self.run(run_id)["result"] for run_id, in self.db.execute("""
            SELECT run_id FROM refresh_job_units WHERE job_id=? ORDER BY revision
        """,(job_id,))]
        return job

    def checkpoint_header(self, wallet, revision):
        row = self.db.execute("SELECT state FROM checkpoints WHERE wallet=? AND revision=?",(wallet,revision)).fetchone()
        require(row is not None,"Missing job checkpoint revision")
        return json.loads(row[0])["header"]


def run_job(store, job_id, io, analyze, *, max_units=None):
    require(max_units is None or isinstance(max_units, int) and max_units > 0, "Invalid completed-unit budget")
    job = store.resume(job_id)
    if job["status"]!="running":
        return store.report(job_id)
    active_run = None
    completed_units = 0
    try:
        head = io.finalized()
        if head["block"] < job["requested_block"]:
            store.stop(job_id,"waiting_finality","Requested height exceeds finalized head")
            return store.report(job_id)
        if job["requested_header"] is None:
            store.pin(job_id,io.target(job["requested_block"]))
        else:
            io.verify_target(job["requested_header"])

        while (job := store.job(job_id))["status"]=="running":
            current = store.current(job["wallet"])
            state = current["state"]
            base = state["header"]["block"]
            require(current["revision"]==job["revision"] and current["status"]=="eligible","Job checkpoint changed")
            pending = store.pending(job["wallet"],job["revision"])
            if pending:
                intent = pending["intent"]
                require(intent.get("job_id")==job_id,"A different job owns the active unit")
            else:
                end = min(base+job["unit_size"],job["requested_block"])
                target = job["requested_header"] if end==job["requested_block"] else io.unit_target(end)
                intent = {"job_id":job_id,"target":target,"source":store.source}
            active_run = store.begin(job["wallet"],job["revision"],intent)
            try:
                site, result = analyze(state,intent["target"])
            except DenseInterval:
                attempted = intent["target"]["block"]-base
                if attempted<=1:
                    raise JobLimit("Single block exceeds unit receipt or transfer capacity") from None
                store.shrink(job_id,active_run["id"],attempted)
                active_run = None
                continue
            io.finish()
            store.commit_unit(job_id,active_run["id"],site,result)
            active_run = None
            completed_units += 1
            if max_units is not None and completed_units >= max_units:
                break
    except (ValueError,KeyError,TimeoutError) as failure:
        from wallet_refresh_engine import CheckpointMismatch
        reason = io.safe_error(failure)
        mismatch = isinstance(failure,CheckpointMismatch)
        if active_run:
            if isinstance(failure,JobLimit):
                with store.write():
                    store.db.execute("UPDATE runs SET status='budget_stopped',error=? WHERE id=? AND status='running'",
                                     (reason,active_run["id"]))
            else:
                store.fail(active_run["id"],reason,quarantine=mismatch)
        elif mismatch:
            store.quarantine(job["wallet"],job["revision"],reason)
        store.stop(job_id,"limit_reached" if isinstance(failure,JobLimit) else "blocked" if mismatch else "retryable",reason)
    return store.report(job_id)
