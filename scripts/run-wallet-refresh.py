"""Local-only forward wallet refresh. Run with --help for bounded operations."""
import argparse
import fcntl
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import sys

from wallet_baseline_analysis import REGISTRY, ZERO, abi_word, require
from wallet_refresh_engine import (
    MAX_BLOCKS, MAX_TRANSFER_LOGS, SCHEMA_VERSION, CheckpointMismatch, Store, account, seed_inventory,
)

SCRIPT = Path(__file__).resolve().parent
DATA = SCRIPT.parent / ".agentrail/data"
OUT = DATA / "wallet-refresh-phase3b"
spec = spec_from_file_location("phase3_evidence", SCRIPT / "pilot-incremental-wallet-refresh.py")
rpc = module_from_spec(spec)
spec.loader.exec_module(rpc)
rpc.OUT, rpc.RPC_LIMIT = OUT, 195
rpc.COSTS.update(eth_getCode=20, eth_getStorageAt=20)
SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"


def recover_journal_tail(path):
    # A request is issued only after its attempt record is flushed. If a
    # process stops during a result write, the intact attempt still consumes
    # budget. Preserve every complete journal row.
    if not path.exists():
        return
    with path.open("rb+") as file:
        data = file.read()
        if data and not data.endswith(b"\n"):
            file.truncate(data.rfind(b"\n") + 1)
            file.flush()
            os.fsync(file.fileno())


class Live(rpc.Pilot):
    def __init__(self):
        recover_journal_tail(OUT/"rpc-evidence.jsonl")
        super().__init__()

    def record(self, row):
        data = json.dumps(row,separators=(",",":")).replace(self.key,"[redacted]")+"\n"
        with self.path.open("a") as file:
            file.write(data)
            file.flush()
            os.fsync(file.fileno())

    def uncached(self, provider, method, params):
        self.cached.pop(self.cache_key(provider, method, params), None)

    def fresh_header(self, provider, label, block):
        tag = hex(block) if isinstance(block, int) else block
        self.uncached(provider, "eth_getBlockByNumber", [tag, False])
        result = self.header(provider, label, block)
        return result

    def fresh_interval(self):
        # Number-based range evidence is reacquired on retry. Hash-pinned
        # contract reads can be reused after rechecking the canonical anchors.
        self.cached = {key:value for key,value in self.cached.items()
                       if key[1] not in ("eth_getLogs", "alchemy_getAssetTransfers",
                                         "eth_getTransactionReceipt", "eth_getTransactionByHash")}

    def call(self, provider, label, method, params):
        return self.rpc(provider, label, method, params)["result"]


def canonical(live, at, label):
    primary = live.fresh_header("alchemy", label, at["block"])
    secondary = live.fresh_header("publicnode", label, at["block"])
    if primary["hash"] != at["hash"] or not rpc.equal_headers(primary, secondary):
        raise CheckpointMismatch(f"Canonical disagreement at block {at['block']}")
    return {"alchemy":primary["rpc_id"],"publicnode":secondary["rpc_id"]}


def input_data():
    phase1 = rpc.verified_phase("wallet-refresh-phase1")
    phase2 = rpc.verified_phase("wallet-refresh-phase2")
    phase3 = rpc.verified_phase("wallet-refresh-phase3")
    previous = rpc.load(phase2 / "checkpoints.json")
    advanced = rpc.load(phase3 / "live-forward.json")
    catalog_path = DATA / "b20/contracts-8453.json"
    versions = {"catalog_sha256":rpc.digest(catalog_path), "classifier_sha256":rpc.digest(SCRIPT/"wallet_baseline_analysis.py")}
    require(versions == {"catalog_sha256":previous["versions"]["catalogSha256"],
                         "classifier_sha256":previous["versions"]["settlementClassifierSha256"]}, "Catalog or classifier digest changed")
    catalog = rpc.load(catalog_path)
    require(len(catalog)==435, "Pinned catalog does not contain 435 tokens")
    roster = rpc.jsonl(phase1/"wallet_baselines.jsonl")
    require(len(roster)==87 and sum(len(w["agent_ids"]) for w in roster)==136, "Unexpected cohort")
    journal = {r["id"]:r["result"] for r in rpc.jsonl(phase2/"rpc-evidence.jsonl") if r["phase"]=="result" and not r["error"]}
    proxy_id, slot_id, impl_id, multi_id = previous["registry"]["closeContract"]["rpcIds"]
    trust = {"proxy":journal[proxy_id],"slot":journal[slot_id],"implementation":journal[impl_id],"multicall":journal[multi_id]}
    return {"versions":versions,"tokens":sorted(catalog),"catalog":set(bytes.fromhex(t[2:]) for t in catalog),
            "roster":roster,"phase2":previous,"phase3":advanced,"registry_trust":trust}


def registry_identity(live, at, trust):
    anchored = {"blockHash":at["hash"],"requireCanonical":True}
    calls = [live.rpc("alchemy","registry-proxy","eth_getCode",[REGISTRY,anchored]),
             live.rpc("alchemy","registry-implementation-slot","eth_getStorageAt",[REGISTRY,SLOT,anchored])]
    require(calls[0]["result"]==trust["proxy"] and calls[1]["result"]==trust["slot"],"Registry proxy or implementation changed")
    address = "0x"+trust["slot"][-40:]
    calls.extend([live.rpc("alchemy","registry-implementation","eth_getCode",[address,anchored]),
                  live.rpc("alchemy","multicall-code","eth_getCode",[rpc.MULTICALL,anchored])])
    require(calls[2]["result"]==trust["implementation"] and calls[3]["result"]==trust["multicall"],"Implementation or Multicall bytecode changed")
    return [r["id"] for r in calls]


def token_metadata(live, at, tokens):
    values, refs = {}, []
    for offset in range(0,len(tokens),145):
        tranche = tokens[offset:offset+145]
        calls = [(token,selector) for token in tranche for selector in ("0x313ce567","0x1b3ed722")]
        row = live.read("token-metadata",rpc.MULTICALL,rpc.aggregate_data(calls),at)
        raw = rpc.aggregate_result(row["result"],at["block"],len(calls))
        for i,token in enumerate(tranche):
            dec,mult=raw[2*i:2*i+2]
            values[token]={"decimals":int(dec,16) if dec is not None else None,
                           "multiplier_wad":str(int(mult,16)) if mult is not None else None}
        refs.append(row["id"])
    return values,refs


def state_for(wallet,header,bindings,inventory,data,source,evidence=None):
    return {"wallet":wallet,"chain_id":8453,"schema_version":SCHEMA_VERSION,"header":header,
            "bindings":{str(k):v for k,v in bindings.items()},"inventory":inventory,"versions":data["versions"],
            "history_complete":False,"unknown_agents":"unresolved","source":source,"evidence":evidence or {}}


def empty_result(state, target, evidence):
    return {"from_block":state["header"]["block"]+1,"through_block":target["block"],
            "base_hash":state["header"]["hash"],"target_hash":target["hash"],"status":"verified_empty",
            "transfers":[],"transactions":[],"evidence":evidence}


def import_previous(store,data):
    phase2,phase3=data["phase2"],data["phase3"]
    require(phase3["checkpoint_coverage_complete"] and not phase3["live_activity_found"],"Cannot import Phase 3 cursor")
    forward={w["wallet"]:w for w in phase3["wallets"]}
    for w in phase2["wallets"]:
        wallet=w["wallet"]
        require(w["checkpointCandidate"] and not w["inventory"]["unknownTokens"],"Phase 2 checkpoint incomplete")
        meta={p["token"]:{"decimals":p["decimals"],"multiplier_wad":p["multiplierWad"]}
              for p in w["inventory"]["positions"]}
        state=state_for(wallet,phase2["finalized"],{b["id"]:b["atCheckpoint"]["agentWallet"] for b in w["binds"]},
                        seed_inventory(w["inventory"]["closing"],meta,phase2["finalized"]["block"]),data,"phase2-verified")
        store.seed(state)
        current=store.current(wallet)
        if current["revision"]!=0:
            continue
        later=forward[wallet]
        require(later["balances_match"] and not later["raw_logs"] and later["closing_positive"]==
                {t:p["balance_raw"] for t,p in state["inventory"].items()},"Phase 3 empty replay does not match seed")
        target=phase3["endpoint"]
        evidence={"artifact":"wallet-refresh-phase3/live-forward.json","rpc_ids":phase3["raw_rpc_ids"]}
        run=store.begin(wallet,0,{"target":target,"source":"phase3-verified"})
        store.commit(run["id"],{**state,"header":target,"source":"phase3-verified","evidence":evidence},
                     empty_result(state,target,evidence))


def prepare(store,live,data):
    import_previous(store,data)
    for row in data["roster"]:
        if store.current(row["wallet"]) is None:
            store.failed_seed(row["wallet"],"Unverified inventory checkpoint")
    anchor=store.metadata("cohort_seed_anchor")
    chain=live.rpc("alchemy","chain","eth_chainId")["result"]
    require(chain=="0x2105" and live.rpc("publicnode","chain","eth_chainId")["result"]=="0x2105","Unexpected network")
    if not anchor:
        anchor=live.fresh_header("alchemy","cohort-finalized","finalized")
        evidence=canonical(live,anchor,"cohort-header")
        store.metadata("cohort_seed_anchor",anchor)
    else:
        finalized=live.fresh_header("alchemy","cohort-finalized","finalized")
        require(finalized["block"]>=anchor["block"],"Seed anchor exceeds current finalized head")
        evidence=canonical(live,anchor,"cohort-header")
    fingerprint=registry_identity(live,anchor,data["registry_trust"])
    ids=sorted({i for w in data["roster"] for i in w["agent_ids"]})
    bindings,binding_refs=rpc.read_relationships(live,anchor,ids)
    metadata,metadata_refs=token_metadata(live,anchor,data["tokens"])
    for row in data["roster"]:
        wallet=row["wallet"]
        current=store.current(wallet)
        if current and current["revision"] is not None:
            continue
        try:
            bound={i:bindings[i]["agent_wallet"] for i in row["agent_ids"]}
            require(all(v==wallet and bindings[i]["owner"] not in (None,ZERO) for i,v in bound.items()),
                    "Known registry bindings at the seed anchor did not all match")
            balances,balance_refs=rpc.read_balances(live,anchor,wallet,data["tokens"],group_size=len(data["tokens"]))
            require(set(balances)==set(data["tokens"]),"Seed does not cover the entire catalog")
            state=state_for(wallet,anchor,bound,seed_inventory(balances,metadata,anchor["block"]),data,"phase3b-finalized",
                            {"headers":evidence,"registry":fingerprint,"bindings":binding_refs,"balances":balance_refs,
                             "token_metadata":metadata_refs,"catalog_contracts":len(data["tokens"])})
            # The block-hash reference requests canonical state. If the seed
            # process is interrupted, the same header is independently rechecked.
            store.seed(state,status="pending_anchor")
        except (ValueError, KeyError) as failure:
            store.failed_seed(wallet,str(failure).replace(live.key,"[redacted]"))
            if live.request_count>=rpc.RPC_LIMIT or any(f": {code}" in str(failure) for code in (429,-32005)):
                break
    try:
        postcheck=canonical(live,anchor,"cohort-after")
    except CheckpointMismatch as failure:
        for item in store.list():
            if item["state"] and item["state"]["source"]=="phase3b-finalized":
                store.quarantine(item["wallet"],item["revision"],str(failure))
        raise
    store.confirm_cohort(postcheck)


def header_chain(live, base, target):
    hashes = {base["block"]:base["hash"]}
    for block in range(base["block"]+1,target["block"]+1):
        header = target if block==target["block"] else live.header("alchemy","interval-header",block)
        if header["parent_hash"]!=hashes[block-1]:
            raise CheckpointMismatch(f"Broken finalized parent chain at block {block}")
        hashes[block]=header["hash"]
    return hashes


def validate_events(events, hashes, ids):
    from wallet_baseline_analysis import METADATA, TRANSFER, WALLET_KEY
    require(events["complete"] and not events["upgrades"],"Registry traversal incomplete or registry upgraded")
    words={"0x"+abi_word(i) for i in ids}
    positions=set()
    for field,selector,index in [("wallet_events",METADATA,1),("nft_transfers",TRANSFER,3)]:
        for log in events[field]:
            block=int(log["blockNumber"],16)
            topics=log["topics"]
            require(log["address"]==REGISTRY and not log.get("removed") and len(topics)==4 and
                    topics[0]==selector and topics[index] in words and
                    (field!="wallet_events" or topics[2]==WALLET_KEY),"Registry event outside query scope")
            if block not in hashes or hashes[block]!=log["blockHash"]:
                raise CheckpointMismatch(f"Registry log disagrees with block {block}")
            position=(block,int(log["transactionIndex"],16),int(log["logIndex"],16))
            require(position not in positions,"Duplicate registry position")
            positions.add(position)


def analyze_interval(live, state, target, data, *, batch_io=None, max_receipts=4, max_logs=MAX_TRANSFER_LOGS):
    wallet=state["wallet"]
    base=state["header"]
    lo,hi=base["block"]+1,target["block"]
    require(1<=hi-lo+1<=MAX_BLOCKS,"Refresh exceeds raw-log coverage limit")
    require(state["versions"]==data["versions"],"Checkpoint catalog or classifier changed")
    live.fresh_interval()
    def anchors(when):
        if batch_io:
            return batch_io.anchors(base,target,when)
        return {"opening":canonical(live,base,"refresh-opening-"+when),
                "target":canonical(live,target,"refresh-target-"+when)}

    before=anchors("before")
    if batch_io:
        batch_io.prefetch_headers(lo,hi)
    hashes=header_chain(live,base,target)
    if batch_io:
        batch_io.prefetch_identity(target,data["registry_trust"])
    fingerprint=registry_identity(live,target,data["registry_trust"])
    indexed=rpc.collect_wallet(live,"shadow-index",wallet,lo,hi,data["catalog"],16)
    ids=sorted(int(i) for i in state["bindings"])
    if batch_io:
        batch_io.prefetch_logs(wallet,lo,hi,ids)
    raw=rpc.raw_wallet(live,"alchemy","shadow-catalog-raw",wallet,lo,hi,data["catalog"])
    require(raw["complete"] and rpc.comparable(raw["rows"])==indexed["records"],
            "Both directions and the full catalog require indexed/raw parity")
    for direction, field in (("fromAddress","from"),("toAddress","to")):
        require(indexed["directions"][direction]["count"] == sum(row[field] == wallet for row in raw["rows"]),
                "Indexed transfer count disagrees with the canonical direction")
    candidate_count = len({r["tx"] for r in raw["rows"]})
    if batch_io:
        batch_io.check_capacity(len(raw["rows"]),candidate_count,max_logs,max_receipts)
    require(len(raw["rows"])<=max_logs and candidate_count<=max_receipts,
            "Interval exceeded receipt or transfer budget")
    for row in raw["rows"]:
        if hashes.get(row["block"])!=row["block_hash"]:
            raise CheckpointMismatch(f"Transfer log disagrees with block {row['block']}")
    opening={int(i):v for i,v in state["bindings"].items()}
    events=rpc.registry_events(live,"alchemy",lo,hi,ids)
    validate_events(events,hashes,ids)
    closing_bindings,bind_refs=rpc.read_relationships(live,target,ids)
    bound_at={}
    for row in raw["rows"]:
        bound_at[(row["tx"],row["log_index"])]=[i for i,v in opening.items()
                                                   if rpc.position_binding(v,events,i,row)==wallet]
    bindings={}
    for i,binding in closing_bindings.items():
        value=rpc.position_binding(opening[i],events,i,{"block":hi,"transaction_index":2**31,"log_index":2**31})
        require(value is not None and binding["agent_wallet"]==value and binding["owner"] not in (None,ZERO),
                "Registry event traversal and target state do not reconcile")
        bindings[i]=value
    if batch_io:
        batch_io.reserve_candidates(candidate_count)
        batch_io.prefetch_receipts(raw["rows"])
    receipts=rpc.prove_receipts(live,raw["rows"],wallet,opening,events,independent=True,max_receipts=max_receipts)
    require(all(r["independent_receipt_matches"] and r["independent_header"] and
                hashes[r["block"]]==r["canonical_header"]["hash"] for r in receipts),
            "Independent receipt or transaction header proof is incomplete")
    closing,balance_refs=rpc.read_balances(live,target,wallet,data["tokens"],group_size=len(data["tokens"]))
    held=[token for token,v in closing.items() if v not in (None,"0")]
    metadata,meta_refs=token_metadata(live,target,held)
    inventory,transfers=account(wallet,state["inventory"],raw["rows"],
                                {r["tx"]:r["classification"] for r in receipts},closing,metadata)
    after=anchors("after")
    evidence={"before":before,"after":after,"registry_contract":fingerprint,
              "interval_block_hashes":hashes,
              "raw_catalog_rpc_ids":raw["rpc_ids"],"catalog_contract_count":len(data["tokens"]),
              "indexed_directions":indexed["directions"],"registry_events":events,
              "target_binding_rpc_ids":bind_refs,"target_balance_rpc_ids":balance_refs,
              "target_metadata_rpc_ids":meta_refs}
    result=empty_result(state,target,evidence)
    if raw["rows"]:
        result.update(status="verified_activity",transfers=transfers,transactions=receipts,
                      raw_transfers=[{**row,"known_bound_ids":bound_at[(row["tx"],row["log_index"])]} for row in raw["rows"]])
    return state_for(wallet,target,bindings,inventory,data,"phase3b-shadow",evidence),result


def refresh(store,live,data,wallet):
    current=store.current(wallet)
    require(current and current["status"]=="eligible","Wallet does not have an eligible local checkpoint")
    state=current["state"]
    base=state["header"]
    rev=current["revision"]
    pending=store.pending(wallet,rev)
    # Keep the original target after interruption. A newer finalized head is
    # only used to ensure the pending target is still inside finality.
    finalized=live.fresh_header("alchemy","refresh-finalized","finalized")
    if finalized["block"]<base["block"]:
        raise CheckpointMismatch("Provider finalized head regressed behind checkpoint")
    if pending:
        intent=pending["intent"]
        require(intent["target"]["block"]<=finalized["block"],"Pinned target is above finalized head")
    else:
        if finalized["block"]==base["block"]:
            try:
                canonical(live,base,"caught-up-check")
            except CheckpointMismatch as failure:
                store.quarantine(wallet,rev,str(failure))
                raise
            return {"wallet":wallet,"status":"caught_up","block":base["block"]}
        hi=min(base["block"]+MAX_BLOCKS,finalized["block"])
        target=finalized if hi==finalized["block"] else live.fresh_header("alchemy","refresh-target",hi)
        intent={"target":target,"source":"phase3b-shadow"}
    run=store.begin(wallet,rev,intent)
    try:
        updated,result=analyze_interval(live,state,intent["target"],data)
        return store.commit(run["id"],updated,result)
    except (ValueError,KeyError,TimeoutError) as failure:
        reason=str(failure).replace(live.key,"[redacted]")
        store.fail(run["id"],reason,quarantine=isinstance(failure,CheckpointMismatch))
        return store.run(run["id"])


def fixtures(data):
    phase1=rpc.verified_phase("wallet-refresh-phase1")
    phase3=rpc.verified_phase("wallet-refresh-phase3")
    spec=spec_from_file_location("phase1_builder",SCRIPT/"build-wallet-baselines.py")
    builder=module_from_spec(spec)
    spec.loader.exec_module(builder)
    trading=DATA/"trading-performance"
    binding=DATA/"agent-b20"
    expansion=trading/"expansion-2026-11-28"
    records={}
    for prefix,path in [("binding",binding/"verification_rpc_evidence.jsonl"),
                        ("pilot",trading/"settlement_rpc_evidence.jsonl"),
                        ("expansion",expansion/"settlement_rpc_evidence.jsonl")]:
        records.update({prefix+":"+r["id"]:r for r in rpc.jsonl(path)})
    from collections import Counter,defaultdict
    positions=defaultdict(set)
    receipts={}
    for row in builder.csv_rows(binding/"historically_verified_bindings.csv"):
        tx=row["transaction_hash"]
        positions[(row["wallet"],tx)].add(int(row["log_index"]))
        receipts[tx]=next(i for i in row["rpc_evidence_ids"].split(";")
                          if records["binding:"+i]["method"]=="eth_getTransactionReceipt")
    results=builder.replay_trades(builder.csv_rows(expansion/"verified_trades.csv"),positions,receipts,
                                  records,rpc.load(expansion/"pool_provenance.json"))
    matched=Counter(r["replayed"]["side"] for r in results if r["parity"])
    exact=Counter(r["replayed"]["side"] for r in results if r["parity"] and r["replayed"]["same_block_pool_proof"])
    require(matched=={"BUY":47,"SELL":35},"Historical classification regression")
    fixture=rpc.load(phase3/"historical-replay.json")
    asset,inventory=next(iter(fixture["inventory"].items()))
    meta={"decimals":inventory["opening"]["decimals"],"multiplier_wad":str(inventory["opening"]["multiplier_wad"])}
    initial=seed_inventory({asset:str(inventory["opening"]["raw"])},{asset:meta},fixture["opening"]["block"])
    raw=fixture["raw"]["rows"]
    final,rows=account(fixture["wallet"],initial,[*raw,raw[0]],
                       {r["tx"]:r["classification"] for r in fixture["receipts"]},{asset:"0"},{})
    require(not final and len(rows)==3 and [r["side"] for r in rows]==["BUY",None,None]
            and all(r["realized_usdc_raw_exact"] is None for r in rows[1:]),"FIFO fixture regression")
    return {"mode":"historical-fixtures-only","live_calls":0,"archived_trade_matches":dict(matched),
            "same_block_attestation_subset":dict(exact),"fixture_interval":fixture["interval"],
            "fixture_outgoing_pages":[p["rows"] for p in fixture["indexed"]["directions"]["fromAddress"]["pages"]],
            "fixture_incoming_pages":[p["rows"] for p in fixture["indexed"]["directions"]["toAddress"]["pages"]],
            "transfers":rows,"closing_inventory":final,"duplicate_ignored":True}


def status(store,live=None):
    wallets=store.list()
    return {"wallets":len(wallets),"eligible":sum(x["status"]=="eligible" for x in wallets),
            "statuses":{key:sum(x["status"]==key for x in wallets) for key in sorted({x["status"] for x in wallets})},
            "anchors":{str(h):sum(x["state"] is not None and x["state"]["header"]["block"]==h for x in wallets)
                       for h in sorted({x["state"]["header"]["block"] for x in wallets if x["state"]})},
            "ineligible":[{k:x[k] for k in ("wallet","status","reason")} for x in wallets if x["status"]!="eligible"],
            "outstanding_runs":[dict(zip(("id","wallet","status","attempts","error"),row))
                                for row in store.db.execute("""
                                    SELECT id,wallet,status,attempts,error FROM runs
                                    WHERE status<>'committed' ORDER BY wallet,id
                                """)],
            **({"rpc":rpc.usage(live)} if live and live.path.exists() else {})}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command",choices=["prepare","status","refresh","fixtures"])
    parser.add_argument("--wallet",action="append")
    opts=parser.parse_args()
    OUT.mkdir(exist_ok=True)
    with (OUT/".run.lock").open("a") as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        store=Store(OUT/"state.sqlite")
        try:
            if opts.command=="status":
                result=status(store)
            elif opts.command=="fixtures":
                result=fixtures(input_data())
            else:
                live=Live()
                try:
                    data=input_data()
                    if opts.command=="prepare":
                        prepare(store,live,data)
                        result=status(store,live)
                    else:
                        require(opts.wallet and 1<=len(opts.wallet)<=3,"Choose one to three pre-seeded wallet addresses")
                        result={"runs":[refresh(store,live,data,w.lower()) for w in dict.fromkeys(opts.wallet)],
                                "rpc":rpc.usage(live)}
                except Exception:
                    if live.path.exists():
                        print(json.dumps(status(store,live),indent=2))
                    raise
            print(json.dumps(result,indent=2))
        finally:
            store.db.close()


if __name__=="__main__":
    try:
        main()
    except (ValueError,RuntimeError,BlockingIOError) as failure:
        print(str(failure),file=sys.stderr)
        sys.exit(1)
