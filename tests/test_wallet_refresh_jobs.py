"""Multi-unit refresh tests, including local replay of recorded wallet movements."""
from hashlib import sha256
from pathlib import Path
from runpy import run_path
import sqlite3
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
import json
SCRIPTS = Path(__file__).resolve().parents[1]/"scripts"
sys.path.insert(0,str(SCRIPTS))
from wallet_refresh_engine import CheckpointMismatch, account, seed_inventory
from wallet_refresh_jobs import DenseInterval, JobLimit, JobStore, run_job

DRIVER = run_path(SCRIPTS/"run-wallet-refresh-job.py")
RPC = DRIVER["rpc"]
UNIT = DRIVER["unit"]
DATA = UNIT.DATA
WALLET = "0x"+"11"*20
TOKEN = "0x"+"22"*20
LIMITS = {"requests":200,"methods":500,"response_bytes":100_000,"elapsed_ms":20_000,"candidates":32}
META = {"decimals":8,"multiplier_wad":str(10**18)}


def header(block):
    return {"block":block,"hash":"0x"+sha256(str(block).encode()).hexdigest()}


def seed(wallet=WALLET, block=100, balances=None):
    balances = balances or {}
    return {"schema_version":1,"chain_id":8453,"wallet":wallet,"header":header(block),
            "versions":{"catalog_sha256":"fixture","classifier_sha256":"fixture"},"bindings":{"1":wallet},
            "inventory":seed_inventory(balances,{k:META for k in balances},block)}


class FixtureIO:
    def __init__(self,store=None,job_id=None,limit=1000):
        self.store,self.job_id,self.limit=store,job_id,limit

    def finalized(self): return header(self.limit)
    def target(self,h): return header(h)
    def unit_target(self,h): return header(h)
    def verify_target(self,h):
        if h!=header(h["block"]):
            raise CheckpointMismatch("fixture target changed")
    def finish(self): pass
    def safe_error(self,exc): return str(exc)

    def candidate(self,count):
        self.store.charge(self.job_id,{"candidates":count})


def empty(state,target):
    return {**state,"header":target},UNIT.empty_result(state,target,{"fixture_only":True})


class WalletRefreshJobsTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path=Path(self.tmp.name)/"state.sqlite"
        self.store=JobStore(self.path)
        self.addCleanup(lambda:self.store.db.close())
        self.store.seed(seed())

    def create(self,span=25,limits=None):
        return self.store.create_job(WALLET,span,limits or LIMITS)["id"]

    def test_partial_job_keeps_target_and_recovers_after_crash(self):
        job=self.create()
        def interrupt(state,t):
            if state["header"]["block"]==110:
                raise KeyboardInterrupt
            return empty(state,t)
        with self.assertRaises(KeyboardInterrupt):
            run_job(self.store,job,FixtureIO(),interrupt)
        self.store.db.close()
        self.store=JobStore(self.path)
        report=self.store.report(job)
        self.assertEqual(report["latest_verified"]["block"],110)
        self.assertEqual(report["requested_block"],125)
        self.assertEqual(report["status"],"running")
        pending=self.store.pending(WALLET,1)
        done=run_job(self.store,job,FixtureIO(),empty)
        self.assertEqual(done["status"],"complete")
        self.assertEqual(self.store.run(pending["id"])["attempts"],2)
        self.assertEqual([(r["from_block"],r["through_block"]) for r in done["batches"]],
                         [(101,110),(111,120),(121,125)])
        self.assertEqual(run_job(self.store,job,FixtureIO(),empty),done)

    def test_rate_limit_retries_same_unverified_unit(self):
        job=self.create()
        def throttle(state,t):
            if state["header"]["block"]==110:
                raise ValueError("HTTP_429")
            return empty(state,t)
        partial=run_job(self.store,job,FixtureIO(),throttle)
        self.assertEqual(partial["latest_verified"]["block"],110)
        self.assertEqual(partial["status"],"retryable")
        self.assertEqual(partial["reason"],"HTTP_429")
        pending=self.store.pending(WALLET,1)
        self.assertEqual(run_job(self.store,job,FixtureIO(),empty)["status"],"complete")
        self.assertEqual(self.store.run(pending["id"])["attempts"],2)

    def test_dense_unit_shrinks_without_skipping(self):
        job=self.create(12)
        def dense(state,t):
            if t["block"]-state["header"]["block"]>5:
                raise DenseInterval("fixture dense")
            return empty(state,t)
        done=run_job(self.store,job,FixtureIO(),dense)
        self.assertEqual(done["status"],"complete")
        self.assertEqual([(r["from_block"],r["through_block"]) for r in done["batches"]],
                         [(101,105),(106,110),(111,112)])
        self.assertEqual(self.store.db.execute("select count(*) from runs where status='superseded'").fetchone(),(1,))

    def test_single_block_density_stops_without_advancing(self):
        job=self.create(1)
        def dense(*args):
            raise DenseInterval("fixture dense")
        stopped=run_job(self.store,job,FixtureIO(),dense)
        self.assertEqual(stopped["status"],"limit_reached")
        self.assertEqual(stopped["latest_verified"]["block"],100)
        self.assertEqual(stopped["batches"],[])

    def test_every_budget_stops_at_previous_committed_unit(self):
        for key in ("requests","methods","response_bytes","elapsed_ms","candidates"):
            with self.subTest(key=key), tempfile.TemporaryDirectory() as tmp:
                store=JobStore(Path(tmp)/"test.sqlite")
                store.seed(seed())
                job=store.create_job(WALLET,20,{**LIMITS,key:1})["id"]
                def analyze(s,t):
                    store.charge(job,{key:1})
                    return empty(s,t)
                stopped=run_job(store,job,FixtureIO(),analyze)
                self.assertEqual(stopped["status"],"limit_reached")
                self.assertEqual(stopped["latest_verified"]["block"],110)
                self.assertEqual(stopped["requested_block"],120)
                self.assertEqual(len(stopped["batches"]),1)
                self.assertIsNone(store.pending(WALLET,1))
                store.db.close()

    def test_interrupted_reservation_is_conservatively_charged(self):
        job=self.create()
        self.store.charge(job,{"requests":1,"methods":3,"response_bytes":200,"elapsed_ms":100},
                          reserve={"bytes":200,"elapsed_ms":100})
        self.store.resume(job)
        usage=self.store.report(job)["usage"]
        self.assertEqual((usage["requests"],usage["methods"],usage["response_bytes"],usage["elapsed_ms"]),(1,3,200,100))
        self.assertIsNone(self.store.job(job)["reservation"])

    def test_atomic_commit_includes_job_link_and_pointer(self):
        job=self.create(10)
        self.store.db.execute("""CREATE TRIGGER fail_job_commit BEFORE INSERT ON refresh_job_units
                                BEGIN SELECT RAISE(ABORT,'simulated crash'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            run_job(self.store,job,FixtureIO(),empty)
        self.assertEqual(self.store.report(job)["latest_verified"]["block"],100)
        self.assertEqual(self.store.current(WALLET)["revision"],0)
        self.assertEqual(self.store.report(job)["batches"],[])
        self.store.db.execute("DROP TRIGGER fail_job_commit")
        self.assertEqual(run_job(self.store,job,FixtureIO(),empty)["status"],"complete")

    def test_changed_job_target_quarantines_after_committed_progress(self):
        job=self.create()
        def interrupt(s,t):
            if s["header"]["block"]==110:
                raise KeyboardInterrupt
            return empty(s,t)
        with self.assertRaises(KeyboardInterrupt):
            run_job(self.store,job,FixtureIO(),interrupt)
        class Reorg(FixtureIO):
            def verify_target(self,h):
                raise CheckpointMismatch("Requested target reorg")
        result=run_job(self.store,job,Reorg(),empty)
        self.assertEqual(result["status"],"blocked")
        self.assertEqual(result["latest_verified"]["block"],110)
        self.assertEqual(self.store.current(WALLET)["status"],"quarantined")

    def test_waits_for_exact_requested_finality(self):
        job=self.create(20)
        report=run_job(self.store,job,FixtureIO(limit=110),empty)
        self.assertIsNone(report["requested_header"])
        self.assertEqual(report["status"],"waiting_finality")
        self.assertEqual(run_job(self.store,job,FixtureIO(limit=120),empty)["status"],"complete")


def archived_rows(wallet,lo,hi):
    observations=RPC.jsonl(DATA/"trading-performance/local_b20_wallet_inventory_flows.jsonl")
    return [r for r in observations if lo<=r["block"]<=hi and wallet in (r["src"],r["dst"])]


def normalized_rows(wallet,lo,hi):
    source=archived_rows(wallet,lo,hi)
    receipts={r["result"]["transactionHash"]:r["result"] for r in RPC.jsonl(DATA/"agent-b20/verification_rpc_evidence.jsonl")
              if r["method"]=="eth_getTransactionReceipt" and r["result"]}
    return [{"tx":r["transaction_hash"],"block":r["block"],"log_index":r["index"],"token":r["token"],
             "from":r["src"],"to":r["dst"],"raw":str(r["raw"]),"timestamp":r["timestamp"],"decimals":r["decimals"],
             "block_hash":receipts[r["transaction_hash"]]["blockHash"],
             "transaction_index":int(receipts[r["transaction_hash"]]["transactionIndex"],16)} for r in source]


class FixturePages:
    """Local one-row pages from the archived transfer rows."""
    def __init__(self,wallet,rows):
        self.rows=rows
        self.wallet=wallet
        self.calls=0

    def rpc(self,provider,label,method,params):
        [q]=params
        self.calls+=1
        direction="from" if "fromAddress" in q else "to"
        items=[r for r in self.rows if r[direction]==self.wallet]
        cursor=int(q.get("pageKey","0"))
        transfers=[{"hash":r["tx"],"uniqueId":r["tx"]+":log:"+str(r["log_index"]),"category":"erc20",
                    "from":r["from"],"to":r["to"],"blockNum":hex(r["block"]),
                    "rawContract":{"value":hex(int(r["raw"])),"decimal":hex(r["decimals"]),"address":r["token"]},
                    "metadata":{"blockTimestamp":r["timestamp"]}} for r in items[cursor:cursor+1]]
        return {"id":self.calls,"result":{"transfers":transfers,**({"pageKey":str(cursor+1)} if transfers else {})}}


def history_stress():
    started=time.perf_counter()
    cases=[]
    panda="0x3e1fe6c4e81b9f59912b0b9074e71dd2f1a61919"
    panda_fixture=RPC.load(DATA/"wallet-refresh-phase3/historical-replay.json")
    for name,wallet,lo,hi in [
        ("Panda settlement and FIFO",panda,*panda_fixture["interval"]),
        ("Five archived candidate transactions","0x8e525bfce1ef40aa8075ef64e45421b5855c8909",61333487,61333833),
    ]:
        rows=normalized_rows(wallet,lo,hi)
        tokens={r["token"] for r in rows}
        closing={}
        opening={}
        for token in tokens:
            historical=next(r for r in RPC.jsonl(DATA/"wallet-refresh-phase1/fifo_inventory.jsonl")
                            if r["wallet"]==wallet and r["token"]==token)
            before=[r for r in archived_rows(wallet,historical["opening_block"]+1,lo-1) if r["token"]==token]
            opening[token]=str(int(historical["opening_balance_raw"])+sum(
                r["raw"]*((r["dst"]==wallet)-(r["src"]==wallet)) for r in before))
            closing[token]=str(int(opening[token])+sum(
                int(r["raw"])*((r["to"]==wallet)-(r["from"]==wallet)) for r in rows if r["token"]==token))
        proofs={r["tx"]:r["classification"] for r in panda_fixture["receipts"]} if wallet==panda else {}
        if wallet==panda:
            assert all(opening[t]==str(panda_fixture["inventory"][t]["opening"]["raw"]) and
                       closing[t]==str(panda_fixture["inventory"][t]["closing"]["raw"]) for t in tokens)

        with tempfile.TemporaryDirectory() as tmp:
            store=JobStore(Path(tmp)/"history.sqlite")
            store.seed(seed(wallet,lo-1,opening))
            job=store.create_job(wallet,hi-lo+1,LIMITS)["id"]
            io=FixtureIO(store,job,limit=hi)
            def analyze(state,target):
                start=state["header"]["block"]+1
                active=[r for r in rows if start<=r["block"]<=target["block"]]
                pages=RPC.collect_wallet(FixturePages(wallet,active),"historical",wallet,start,target["block"],
                                         {bytes.fromhex(t[2:]) for t in tokens},1)
                assert pages["records"]==RPC.comparable(active)
                io.candidate(len({r["tx"] for r in active}))
                balances={t:int(state["inventory"].get(t,{}).get("balance_raw","0")) for t in tokens}
                for r in active:
                    balances[r["token"]]+=int(r["raw"])*((r["to"]==wallet)-(r["from"]==wallet))
                next_inventory,movements=account(wallet,state["inventory"],active,proofs,
                    {t:str(v) for t,v in balances.items()},{t:META for t in tokens})
                evidence={"fixture_only":True,"indexed_directions":pages["directions"],
                          "archived_positions":[[r["block_hash"],r["tx"],r["log_index"]] for r in active]}
                result={**UNIT.empty_result(state,target,evidence),"transfers":movements,
                        "status":"fixture_activity" if active else "fixture_empty"}
                return {**state,"header":target,"inventory":next_inventory},result
            recoveries=[]
            if wallet!=panda:
                def interrupt(s,t):
                    if s["header"]["block"]==lo+19:
                        raise KeyboardInterrupt
                    return analyze(s,t)
                try:
                    run_job(store,job,io,interrupt)
                except KeyboardInterrupt:
                    pass
                else:
                    raise AssertionError("Expected archive-fixture interruption")
                store.db.close()
                store=JobStore(Path(tmp)/"history.sqlite")
                io=FixtureIO(store,job,limit=hi)
                assert store.report(job)["latest_verified"]["block"]==lo+19
                recoveries.append({"fault":"interruption","retained_block":lo+19})

                def throttle(s,t):
                    if s["header"]["block"]==lo+39:
                        raise ValueError("HTTP_429")
                    return analyze(s,t)
                throttled=run_job(store,job,io,throttle)
                assert throttled["status"]=="retryable" and throttled["latest_verified"]["block"]==lo+39
                recoveries.append({"fault":"simulated_429","retained_block":lo+39})
            done=run_job(store,job,io,analyze)
            assert done["status"]=="complete"
            final=store.current(wallet)["state"]["inventory"]
            assert all(str(final.get(t,{}).get("balance_raw","0"))==closing[t] for t in tokens)
            moves=[m for r in done["batches"] for m in r["transfers"]]
            assert len(moves)==len(rows)
            cases.append({"name":name,"interval":[lo,hi],"batches":len(done["batches"]),
                          "empty_batches":sum(r["status"]=="fixture_empty" for r in done["batches"]),
                          "candidates":done["usage"]["candidates"],"transfers":len(moves),
                          "buys":sum(m["side"]=="BUY" for m in moves),"sells":sum(m["side"]=="SELL" for m in moves),
                          "pages":sum(len(side["pages"]) for r in done["batches"]
                                      for side in r["evidence"]["indexed_directions"].values()),
                          "balances":{"opening_raw":opening,"closing_raw":closing},
                          "unknown_basis_retained":all(m.get("realized_usdc_raw_exact") is None for m in moves),
                          "recoveries":recoveries,
                          "evidence_mode":"Archived transfers and receipt positions; synthetic interval headers and cursor pagination",
                          "intermediate_balances":"Derived from archived scoped transfers"})
            store.db.close()
    return {"mode":"offline_fixture","external_requests":0,"cases":cases,
            "elapsed_seconds":round(time.perf_counter()-started,4)}


class HistoryTests(unittest.TestCase):
    def test_real_archived_movements_with_more_than_four_candidates(self):
        stress=history_stress()
        self.assertEqual(stress["cases"][0]["buys"],1)
        self.assertGreater(stress["cases"][1]["candidates"],4)
        self.assertGreater(stress["cases"][1]["batches"],30)
        self.assertTrue(all(c["unknown_basis_retained"] for c in stress["cases"]))

    def test_five_real_candidate_logs_fit_one_dense_simulated_unit(self):
        wallet="0x8e525bfce1ef40aa8075ef64e45421b5855c8909"
        rows=normalized_rows(wallet,61333487,61333833)
        moved=[{**r,"block":101,"block_hash":header(101)["hash"],"log_index":i,"transaction_index":i}
               for i,r in enumerate(rows)]
        self.assertGreater(len({r["tx"] for r in moved}),4)
        DRIVER["IO"].check_capacity(len(moved),len(moved),DRIVER["MAX_UNIT_LOGS"],DRIVER["MAX_UNIT_RECEIPTS"])
        opening={r["token"]:"100000000000" for r in moved}
        closing={t:str(int(v)+sum(int(r["raw"])*((r["to"]==wallet)-(r["from"]==wallet))
                   for r in moved if r["token"]==t)) for t,v in opening.items()}
        inventory,res=account(wallet,seed(wallet,100,opening)["inventory"],moved+[moved[0]],{},
                              closing,{token:META for token in opening})
        self.assertEqual(len(res),5)
        self.assertTrue(all(l["basis"] is None for p in inventory.values() for l in p["lots"]))
        with self.assertRaisesRegex(ValueError,"Conflicting duplicate"):
            account(wallet,seed(wallet,100,opening)["inventory"],[moved[0],{**moved[0],"raw":"1"}],
                    {},closing,{t:META for t in opening})


class TransportTests(unittest.TestCase):
    def test_batch_cache_does_not_accept_stale_number_based_logs(self):
        obj=DRIVER["IO"].__new__(DRIVER["IO"])
        addr="alchemy"
        query=[{"fromBlock":"0x1","toBlock":"0xa"}]
        obj.cached={
            obj.cache_key(addr,"eth_getLogs",query): {"result":[]},
            obj.cache_key(addr,"eth_call",[{"to":TOKEN,"data":"0x"},{"blockHash":header(100)["hash"]}]):{"result":"0x0"},
        }
        obj.fresh_interval()
        self.assertNotIn(obj.cache_key(addr,"eth_getLogs",query),obj.cached)
        self.assertEqual(len(obj.cached),1)

    def exercise_transport(self, tmp, response_bytes=4_000, fault=None):
        store=JobStore(Path(tmp)/"transport.sqlite")
        self.addCleanup(store.db.close)
        store.seed(seed())
        job=store.create_job(WALLET,10,{**LIMITS,"response_bytes":response_bytes})
        io=DRIVER["IO"].__new__(DRIVER["IO"])
        io.store,io.job_id=store,job["id"]
        io.urls={"alchemy":("example.invalid","/")}
        io.key="fixture"
        io.cached={}
        io.connections={}
        io.journal=Path(tmp)/"journal"
        io.n=0
        io.sample=time.monotonic()
        reads=[]

        class Wire:
            def __init__(self, host, timeout):
                self.sock=None
            def connect(self):
                self.sock=self
            def settimeout(self, value):
                pass
            def close(self):
                self.sock=None
            def request(self,verb,path,payload,headers):
                items=json.loads(payload)
                outgoing=[{"id":x["id"],"result":x["method"]} for x in reversed(items)]
                if fault=="duplicate":
                    outgoing[1]=outgoing[0]
                self.response=json.dumps(outgoing).encode()
                self.length=len(self.response)
                self.status=200
                self.fp=None
            def getresponse(self):
                return self
            def isclosed(self):
                return not self.response
            def read1(self,count):
                reads.append(count)
                first,self.response=self.response[:count],self.response[count:]
                self.length=len(self.response)
                return first

        with patch.dict(DRIVER["IO"].request.__globals__,{"HTTPSConnection":Wire}):
            calls=[("a","eth_chainId",[]),("b","eth_getBlockByNumber",["finalized",False])]
            rows=io.batch("alchemy",calls,optional=True)
        return store.job(job["id"]),rows,reads

    def test_transport_matches_reordered_batch_ids_and_counts_methods(self):
        with tempfile.TemporaryDirectory() as tmp:
            job, rows, _ = self.exercise_transport(tmp)
            self.assertEqual([r["result"] for r in rows],["eth_chainId","eth_getBlockByNumber"])
            self.assertEqual((job["usage"]["requests"],job["usage"]["methods"]),(1,2))

    def test_transport_rejects_duplicate_batch_ids_without_partial_success(self):
        with tempfile.TemporaryDirectory() as tmp:
            _,rows,_=self.exercise_transport(tmp,fault="duplicate")
            self.assertTrue(all(row["error"] and row["result"] is None for row in rows))

    def test_transport_stops_reading_at_remaining_byte_budget(self):
        with tempfile.TemporaryDirectory() as tmp:
            job,rows,reads=self.exercise_transport(tmp,response_bytes=20)
            self.assertEqual(reads,[20])
            self.assertTrue(all(row["error"]["code"]=="JOB_LIMIT" for row in rows))
            self.assertEqual(job["usage"]["response_bytes"],20)


if __name__=="__main__":
    unittest.main()
