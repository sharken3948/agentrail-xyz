"""Local contiguous refresh jobs with durable per-job budgets."""
import argparse
from collections import Counter, defaultdict
import fcntl
from http.client import HTTPSConnection, HTTPException
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
from socket import gaierror
import sqlite3
import sys
import time

from wallet_baseline_analysis import METADATA, REGISTRY, TRANSFER, WALLET_KEY, abi_word, require
from wallet_refresh_engine import CheckpointMismatch
from wallet_refresh_jobs import DenseInterval, JobLimit, JobStore, run_job

SCRIPT = Path(__file__).resolve().parent
spec = spec_from_file_location("single_unit_refresh",SCRIPT/"run-wallet-refresh.py")
unit = module_from_spec(spec)
spec.loader.exec_module(unit)
rpc = unit.rpc
OUT = unit.DATA/"wallet-refresh-phase3c"
RPC_CAP = 195
MAX_JOB_BLOCKS = 500
MAX_UNIT_RECEIPTS = 12
MAX_UNIT_LOGS = 48
MAX_REPLY_BYTES = 1_500_000
DEFAULT_LIMITS = {"requests":175,"methods":600,"candidates":32,"response_bytes":8_000_000,"elapsed_ms":180_000}
ALCHEMY_HOST = "base-mainnet.g.alchemy.com"
PUBLICNODE_HOST = "base-rpc.publicnode.com"


class IO:
    """Budget checks cover HTTP attempts and all contained JSON-RPC methods."""
    output = OUT
    request_cap = RPC_CAP

    def __init__(self, store, job_id):
        self.store,self.job_id = store,job_id
        self.key=rpc.alchemy_api_key()
        self.urls={"alchemy":(ALCHEMY_HOST,"/v2/"+self.key),"publicnode":(PUBLICNODE_HOST,"/")}
        self.connections={}
        self.cached={}
        self.journal=self.output/"rpc-evidence.jsonl"
        unit.recover_journal_tail(self.journal)
        self.n=sum(row["phase"]=="attempt" for row in rpc.jsonl(self.journal)) if self.journal.exists() else 0
        self.sample=time.monotonic()

    def safe_error(self, exc):
        return str(exc).replace(self.key,"[redacted]")

    def record(self,row):
        with self.journal.open("a") as f:
            f.write(json.dumps(row,separators=(",",":")).replace(self.key,"[redacted]")+"\n")
            f.flush()
            os.fsync(f.fileno())

    def finish(self):
        elapsed=max(0,round((time.monotonic()-self.sample)*1000))
        self.store.charge(self.job_id,{"elapsed_ms":elapsed})
        self.sample=time.monotonic()

    def reserve_candidates(self,count):
        self.store.charge(self.job_id,{"candidates":count})

    @staticmethod
    def check_capacity(logs,candidates,max_logs,max_receipts):
        if logs>max_logs or candidates>max_receipts:
            raise DenseInterval("Interval exceeded receipt or transfer capacity")

    @staticmethod
    def cache_key(provider,method,params):
        return (provider,method,json.dumps(params,sort_keys=True,separators=(",",":")))

    def fresh_interval(self):
        ephemeral={"eth_getLogs","alchemy_getAssetTransfers","eth_getTransactionReceipt","eth_getTransactionByHash"}
        self.cached={k:v for k,v in self.cached.items() if k[1] not in ephemeral}

    def rpc(self,provider,label,method,params=None,optional=False):
        params=params or []
        k=self.cache_key(provider,method,params)
        if k in self.cached:
            return self.cached[k]
        rows=self.batch(provider,[(label,method,params)],optional=optional)
        return rows[0]

    def batch(self,provider,calls,*,optional=False,fresh=False):
        require(bool(calls) and len(calls)<=10 and provider in self.urls,"Invalid RPC batch")
        results={}
        pending=[]
        for label,method,params in calls:
            k=self.cache_key(provider,method,params)
            if not fresh and k in self.cached:
                results[k]=self.cached[k]
            else:
                pending.append((label,method,params))
        if pending:
            for row in self.request(provider,pending):
                k=self.cache_key(provider,row["method"],row["params"])
                results[k]=row
                if row["error"] is None:
                    self.cached[k]=row
        ordered=[results[self.cache_key(provider,method,params)] for _,method,params in calls]
        if not optional:
            for row in ordered:
                if row["error"]:
                    if row["error"]["code"]=="JOB_LIMIT":
                        raise JobLimit(row["error"]["message"])
                    raise ValueError(f"{row['label']}: {row['error']['code']}")
        return ordered

    def request(self,provider,calls):
        if self.n >= self.request_cap:
            raise JobLimit("Phase external HTTP attempt cap reached")
        self.finish()
        started=time.monotonic()
        job=self.store.job(self.job_id)
        reserve_bytes=min(MAX_REPLY_BYTES,job["limits"]["response_bytes"]-job["usage"]["response_bytes"])
        remaining_time=job["limits"]["elapsed_ms"]-job["usage"]["elapsed_ms"]
        reserve_time=min(10_000,remaining_time)
        if reserve_bytes<=0 or reserve_time<=0:
            raise JobLimit("Job response byte or elapsed-time limit reached")
        cu=sum(rpc.COSTS[method] for _,method,_ in calls) if provider=="alchemy" else 0
        self.store.charge(self.job_id,{"requests":1,"methods":len(calls),"response_bytes":reserve_bytes,
                                      "elapsed_ms":reserve_time,"alchemy_cu":cu},
                          reserve={"bytes":reserve_bytes,"elapsed_ms":reserve_time})
        self.n+=1
        request_id=self.n
        plan=[{"id":f"{request_id}:{i}","label":label,"method":method,"params":params}
              for i,(label,method,params) in enumerate(calls)]
        body=[{k:r[k] for k in ("id","method","params")}|{"jsonrpc":"2.0"} for r in plan]
        self.record({"phase":"attempt","id":request_id,"job_id":self.job_id,"provider":provider,"calls":plan})
        wait_until=started+reserve_time/1000
        host,path=self.urls[provider]
        status=None
        chunks=[]
        received=0
        error=None
        conn=self.connections.get(provider)
        if conn is None:
            conn=HTTPSConnection(host,timeout=reserve_time/1000)
            self.connections[provider]=conn

        def set_timeout():
            remaining=wait_until-time.monotonic()
            if remaining<=0:
                raise TimeoutError("RPC deadline")
            if conn.sock:
                conn.sock.settimeout(remaining)
            return remaining

        try:
            conn.timeout=set_timeout()
            if conn.sock is None:
                conn.connect()
            set_timeout()
            conn.request("POST",path,json.dumps(body if len(body)>1 else body[0]),
                         {"Content-Type":"application/json","Accept-Encoding":"identity","Connection":"keep-alive"})
            set_timeout()
            response=conn.getresponse()
            status=response.status
            while not response.isclosed():
                remaining=reserve_bytes-received
                if remaining==0:
                    raise JobLimit("Response byte limit reached before a complete RPC response")
                timeout=set_timeout()
                # A close-delimited response may move the socket from the
                # connection to the response while its body is being read.
                transport=getattr(getattr(response.fp,"raw",None),"_sock",None)
                if transport:
                    transport.settimeout(timeout)
                chunk=response.read1(min(65_536,remaining))
                if not chunk:
                    break
                chunks.append(chunk)
                received+=len(chunk)
            set_timeout()
            require(response.length in (None,0),"Truncated RPC HTTP response")
            payload=json.loads(b"".join(chunks))
            if status!=200:
                issue=payload.get("error",{}) if isinstance(payload,dict) else {}
                raise ValueError(issue.get("message",f"HTTP_{status}"))
            responses=payload if isinstance(payload,list) else [payload]
            by_id={p.get("id"):p for p in responses if isinstance(p,dict)}
            require(len(responses)==len(plan) and set(by_id)=={r["id"] for r in plan},"RPC batch IDs missing or duplicated")
        except JobLimit as failure:
            error={"code":"JOB_LIMIT","message":str(failure)}
        except TimeoutError:
            error={"code":"TIMEOUT","message":"RPC deadline exceeded"}
        except (gaierror,OSError,HTTPException,ValueError) as failure:
            error={"code":f"HTTP_{status}" if status and status!=200 else type(failure).__name__,
                   "message":str(failure)[:300]}
        finally:
            if error is not None:
                conn.close()
                self.connections.pop(provider,None)
        completed=time.monotonic()
        actual_elapsed=max(0,round((completed-started)*1000))
        elapsed=min(remaining_time,actual_elapsed)
        if actual_elapsed>=remaining_time:
            error={"code":"JOB_LIMIT","message":"Job elapsed-time limit reached"}
        elif actual_elapsed>=reserve_time and error is None:
            error={"code":"TIMEOUT","message":"RPC deadline exceeded"}
        self.store.charge(self.job_id,{"response_bytes":received-reserve_bytes,"elapsed_ms":elapsed-reserve_time},settle=True)
        results=[]
        for call in plan:
            value=by_id[call["id"]] if error is None else {}
            failure=error or value.get("error")
            if not failure and ("result" not in value or value["result"] is None):
                failure={"code":"MISSING_RESULT"}
            results.append({**call,"error":failure,"result":value.get("result")})
        self.record({"phase":"result","id":request_id,"job_id":self.job_id,"provider":provider,
                     "status":status,"response_bytes":received,"elapsed_ms":elapsed,"calls":results})
        self.sample=completed
        return results

    def header(self,provider,label,block,optional=False):
        # Reuse the existing canonical header parser with a metered transport.
        return rpc.Pilot.header(self,provider,label,block,optional)

    def logs(self,provider,label,lo,hi,topics,address=None,optional=False):
        return rpc.Pilot.logs(self,provider,label,lo,hi,topics,address,optional)

    def read(self,label,address,data,header):
        return rpc.Pilot.read(self,label,address,data,header)

    def finalized(self):
        for provider in ("alchemy","publicnode"):
            chain=self.rpc(provider,"chain","eth_chainId")["result"]
            require(chain=="0x2105","Unexpected chain ID")
        self.batch("alchemy",[("job-finalized","eth_getBlockByNumber",["finalized",False])],fresh=True)
        return self.header("alchemy","job-finalized","finalized")

    def paired_headers(self,heights,label):
        calls=[(label,"eth_getBlockByNumber",[hex(h),False]) for h in dict.fromkeys(heights)]
        output={}
        for provider in ("alchemy","publicnode"):
            self.batch(provider,calls,fresh=True)
            output[provider]={h:self.header(provider,label,h) for h in heights}
        for h in heights:
            if not rpc.equal_headers(output["alchemy"][h],output["publicnode"][h]):
                raise CheckpointMismatch(f"Canonical disagreement at block {h}")
        return output

    def target(self,height):
        return self.paired_headers([height],"job-target")["alchemy"][height]

    def verify_target(self,header):
        if self.target(header["block"])["hash"]!=header["hash"]:
            raise CheckpointMismatch("Requested finalized target hash changed")

    def unit_target(self,height):
        return self.header("alchemy","unit-target",height)

    def anchors(self,base,target,when):
        headers=self.paired_headers([base["block"],target["block"]],"unit-anchors-"+when)
        output={}
        for name,pinned in (("opening",base),("target",target)):
            h=pinned["block"]
            if headers["alchemy"][h]["hash"]!=pinned["hash"]:
                raise CheckpointMismatch(f"Pinned checkpoint hash changed at block {h}")
            output[name]={p:result[h]["rpc_id"] for p,result in headers.items()}
        return output

    def prefetch_headers(self,lo,hi):
        if lo<hi:
            self.batch("alchemy",[("interval-header","eth_getBlockByNumber",[hex(h),False]) for h in range(lo,hi)])

    def prefetch_identity(self,at,trust):
        anchor={"blockHash":at["hash"],"requireCanonical":True}
        self.batch("alchemy",[
            ("registry-proxy","eth_getCode",[REGISTRY,anchor]),
            ("registry-implementation-slot","eth_getStorageAt",[REGISTRY,unit.SLOT,anchor]),
            ("registry-implementation","eth_getCode",["0x"+trust["slot"][-40:],anchor]),
            ("multicall-code","eth_getCode",[rpc.MULTICALL,anchor]),
        ])

    def prefetch_logs(self,wallet,lo,hi,ids):
        addr="0x"+abi_word(wallet)
        agents=["0x"+abi_word(i) for i in ids]
        calls=[]
        for label,topics,address in [
            ("shadow-catalog-raw:out",[TRANSFER,addr],None),
            ("shadow-catalog-raw:in",[TRANSFER,None,addr],None),
            ("registry:wallet-metadata",[METADATA,agents,WALLET_KEY],REGISTRY),
            ("registry:nft-transfer",[TRANSFER,None,None,agents],REGISTRY),
            ("registry:upgraded",[rpc.UPGRADED],REGISTRY),
        ]:
            query={"fromBlock":hex(lo),"toBlock":hex(hi),"topics":topics}
            if address:
                query["address"]=address
            calls.append((label,"eth_getLogs",[query]))
        self.batch("alchemy",calls)

    def prefetch_receipts(self, rows):
        transactions=list(dict.fromkeys(row["tx"] for row in rows))
        heights=list(dict.fromkeys(row["block"] for row in rows))
        receipts=[("receipt","eth_getTransactionReceipt",[tx]) for tx in transactions]
        headers=[("receipt-block","eth_getBlockByNumber",[hex(height),False]) for height in heights]
        for provider in ("alchemy","publicnode"):
            calls=receipts+headers
            for offset in range(0,len(calls),10):
                self.batch(provider,calls[offset:offset+10])

    def close(self):
        for connection in self.connections.values():
            connection.close()
        self.connections.clear()


def import_store():
    prior=rpc.verified_phase("wallet-refresh-phase3b")
    target=OUT/"state.sqlite"
    existing=target.exists()
    if not existing:
        source=sqlite3.connect((prior/"state.sqlite").resolve().as_uri()+"?mode=ro",uri=True)
        temp=OUT/".import.sqlite"
        dest=sqlite3.connect(temp)
        try:
            source.backup(dest)
        finally:
            source.close()
            dest.close()
        temp.replace(target)
    return JobStore(target)


def run_live(store,job_id):
    started=time.monotonic()
    data=unit.input_data()
    io=IO(store,job_id)
    def analyze(state,target):
        updated,result=unit.analyze_interval(io,state,target,data,batch_io=io,
                                            max_receipts=MAX_UNIT_RECEIPTS,max_logs=MAX_UNIT_LOGS)
        updated["source"]="phase3c-shadow"
        evidence=result["evidence"]
        evidence["rpc_namespace"]="wallet-refresh-phase3c/rpc-evidence.jsonl"
        return updated,result
    try:
        result=run_job(store,job_id,io,analyze)
    finally:
        io.close()
    result["invocation_wall_seconds"]=round(time.monotonic()-started,4)
    return result


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    sub=parser.add_subparsers(dest="command",required=True)
    start=sub.add_parser("start")
    start.add_argument("wallet")
    start.add_argument("--blocks",type=int,required=True)
    for name,val in DEFAULT_LIMITS.items():
        start.add_argument("--"+name.replace("_","-"),type=int,default=val)
    for name in ("resume","status"):
        sub.add_parser(name).add_argument("job_id")
    args=parser.parse_args()
    OUT.mkdir(exist_ok=True)
    with (OUT/".run.lock").open("a") as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        store=import_store()
        try:
            if args.command=="start":
                require(1<=args.blocks<=MAX_JOB_BLOCKS,"Requested block span outside bounds")
                limits={name:getattr(args,name) for name in DEFAULT_LIMITS}
                require(all(0<value<=DEFAULT_LIMITS[k] for k,value in limits.items()),"Invalid job limits")
                job=store.create_job(args.wallet.lower(),args.blocks,limits)
                print(json.dumps({"job_id":job["id"],"requested_block":job["requested_block"]}),file=sys.stderr,flush=True)
                result=run_live(store,job["id"])
            elif args.command=="resume":
                result=run_live(store,args.job_id)
            else:
                result=store.report(args.job_id)
            print(json.dumps(result,indent=2))
            if result["status"]!="complete":
                sys.exit(2)
        finally:
            store.db.close()


if __name__=="__main__":
    try:
        main()
    except (ValueError,RuntimeError,BlockingIOError) as failure:
        print(str(failure),file=sys.stderr)
        sys.exit(1)
