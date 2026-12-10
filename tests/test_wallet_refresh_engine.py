"""Offline tests for the local shadow runner and durable checkpoint transitions."""
from copy import deepcopy
from pathlib import Path
from runpy import run_path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
from wallet_refresh_engine import CheckpointMismatch, Store, account, seed_inventory
from wallet_baseline_analysis import METADATA, REGISTRY, TRANSFER, WALLET_KEY, ZERO, abi_word

RUNNER = run_path(SCRIPTS / "run-wallet-refresh.py")
WALLET = "0x" + "11"*20
OTHER = "0x" + "22"*20
TOKEN = "0x" + "33"*20
HASH = "0x" + "aa"*32
TARGET = "0x" + "bb"*32
TX = "0x" + "cc"*32
META = {"decimals":8,"multiplier_wad":str(10**18)}


def checkpoint():
    return {"schema_version":1,"chain_id":8453,"wallet":WALLET,"header":{"block":100,"hash":HASH},
            "versions":{"catalog_sha256":"catalog","classifier_sha256":"classifier"},"bindings":{"1":WALLET},
            "inventory":seed_inventory({TOKEN:"3"},{TOKEN:META},100)}


def movement(index, quantity, incoming):
    return {"tx":TX[:-2]+f"{index:02x}","block":101,"block_hash":TARGET,"transaction_index":index,
            "log_index":index,"token":TOKEN,"raw":str(quantity),
            "from":OTHER if incoming else WALLET,"to":WALLET if incoming else OTHER}


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name)/"shadow.sqlite"
        self.store = Store(self.path)
        self.addCleanup(lambda:self.store.db.close())
        self.state = checkpoint()
        self.store.seed(self.state)
        self.target={"block":101,"hash":TARGET}
        self.intent={"target":self.target,"source":"phase3b-shadow"}
        self.result=RUNNER["empty_result"](self.state,self.target,{})

    def test_complete_empty_commit_is_idempotent(self):
        run=self.store.begin(WALLET,0,self.intent)
        state={**self.state,"header":self.target}
        committed=self.store.commit(run["id"],state,self.result)
        self.assertEqual(committed["status"],"committed")
        self.assertEqual(committed["result"]["status"],"verified_empty")
        self.assertEqual(self.store.current(WALLET)["state"]["inventory"],self.state["inventory"])
        self.assertEqual(self.store.commit(run["id"],state,self.result),committed)
        self.assertEqual(self.store.current(WALLET)["revision"],1)
        with self.assertRaises(ValueError):
            self.store.commit(run["id"],state,{**self.result,"status":"changed"})

    def test_interruption_reopens_same_pinned_run(self):
        first=self.store.begin(WALLET,0,self.intent)
        self.store.db.close()
        self.store=Store(self.path)
        self.assertEqual(self.store.pending(WALLET,0)["id"],first["id"])
        resumed=self.store.begin(WALLET,0,self.intent)
        self.assertEqual(resumed["attempts"],2)
        with self.assertRaisesRegex(ValueError,"Resume"):
            self.store.begin(WALLET,0,{**self.intent,"target":{**self.target,"block":102}})

    def test_crash_at_commit_rolls_back_checkpoint_and_result(self):
        run=self.store.begin(WALLET,0,self.intent)
        self.store.db.execute("""CREATE TRIGGER interrupt_commit BEFORE UPDATE ON runs
            WHEN NEW.status='committed' BEGIN SELECT RAISE(ABORT,'simulated interruption'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.store.commit(run["id"],{**self.state,"header":self.target},self.result)
        self.assertEqual(self.store.current(WALLET)["revision"],0)
        self.assertIsNone(self.store.run(run["id"])["result"])
        self.store.db.execute("DROP TRIGGER interrupt_commit")
        self.store.begin(WALLET,0,self.intent)
        self.assertEqual(self.store.commit(run["id"],{**self.state,"header":self.target},self.result)["status"],"committed")

    def test_rate_limit_stays_retryable_and_never_repins(self):
        class Provider:
            key="synthetic-token"
            def fresh_header(self, provider, label, height):
                return {"block":102,"hash":TARGET} if height=="finalized" else {"block":height,"hash":TARGET}

        run=self.store.begin(WALLET,0,self.intent)
        refresh=RUNNER["refresh"]
        with patch.dict(refresh.__globals__,{"analyze_interval":lambda *args: self.fail_rate()}):
            failed=refresh(self.store,Provider(),{},WALLET)
        self.assertEqual(failed["status"],"retryable")
        self.assertIn("429",failed["error"])
        self.assertEqual(self.store.current(WALLET)["revision"],0)
        with patch.dict(refresh.__globals__,{"analyze_interval":lambda *args: (
                {**self.state,"header":self.target},self.result)}):
            recovered=refresh(self.store,Provider(),{},WALLET)
        self.assertEqual(recovered["id"],run["id"])
        self.assertEqual(recovered["intent"]["target"]["block"],101)
        self.assertEqual(recovered["status"],"committed")

    @staticmethod
    def fail_rate():
        raise ValueError("shadow-index: 429 provider rate limit")

    def test_reorg_quarantines_without_advancing(self):
        class Provider:
            key="synthetic-token"
            def fresh_header(self, provider, label, height):
                return {"block":101,"hash":TARGET}

        def mismatch(*args):
            raise CheckpointMismatch("Reorganization detected")
        refresh=RUNNER["refresh"]
        with patch.dict(refresh.__globals__,{"analyze_interval":mismatch}):
            self.assertEqual(refresh(self.store,Provider(),{},WALLET)["status"],"blocked")
        self.assertEqual(self.store.current(WALLET)["status"],"quarantined")
        self.assertEqual(self.store.current(WALLET)["revision"],0)

    def test_seed_pending_until_postcheck(self):
        state={**self.state,"wallet":OTHER,"bindings":{"1":OTHER}}
        self.store.seed(state,status="pending_anchor")
        self.assertEqual(self.store.current(OTHER)["status"],"pending_anchor")
        self.store.confirm_cohort({"alchemy":2,"publicnode":3})
        self.assertEqual(self.store.current(OTHER)["status"],"eligible")

    def test_result_cannot_jump_over_a_block(self):
        run=self.store.begin(WALLET,0,self.intent)
        with self.assertRaisesRegex(ValueError,"transition"):
            self.store.commit(run["id"],{**self.state,"header":self.target},{**self.result,"from_block":102})
        self.assertEqual(self.store.current(WALLET)["revision"],0)


class EvidenceTests(unittest.TestCase):
    def test_torn_result_keeps_attempt_budget_on_resume(self):
        with tempfile.TemporaryDirectory() as tmp:
            journal=Path(tmp)/"rpc-evidence.jsonl"
            intact=b'{"id":1,"phase":"attempt"}\n'
            journal.write_bytes(intact+b'{"id":1,"phase":"res')
            RUNNER["recover_journal_tail"](journal)
            self.assertEqual(journal.read_bytes(),intact)
            RUNNER["recover_journal_tail"](journal)
            self.assertEqual(journal.read_bytes(),intact)

    def test_parent_hash_mismatch(self):
        target={"block":101,"hash":TARGET,"parent_hash":TARGET}
        with self.assertRaises(CheckpointMismatch):
            RUNNER["header_chain"](None,{"block":100,"hash":HASH},target)

    def test_same_block_transfer_clears_binding_then_metadata_restores(self):
        agent="0x"+abi_word(1)
        event={"address":REGISTRY,"blockHash":TARGET,"blockNumber":hex(101),"transactionIndex":"0x02"}
        nft={**event,"logIndex":"0x03","topics":[TRANSFER,"0x"+abi_word(WALLET),"0x"+abi_word(OTHER),agent]}
        value="0x"+abi_word(32)+abi_word(20)+WALLET[2:].ljust(64,"0")
        meta={**event,"logIndex":"0x08","topics":[METADATA,agent,WALLET_KEY,"0x"+"0"*64],"data":value}
        events={"complete":True,"upgrades":[],"wallet_events":[meta],"nft_transfers":[nft]}
        RUNNER["validate_events"](events,{101:TARGET},[1])
        binding=RUNNER["rpc"].position_binding
        position={"block":101,"transaction_index":2}
        self.assertEqual(binding(WALLET,events,1,{**position,"log_index":2}),WALLET)
        self.assertEqual(binding(WALLET,events,1,{**position,"log_index":5}),ZERO)
        self.assertEqual(binding(WALLET,events,1,{**position,"log_index":9}),WALLET)
        with self.assertRaises(CheckpointMismatch):
            RUNNER["validate_events"](events,{101:HASH},[1])

    def test_fifo_duplicate_and_unknown_basis(self):
        state=checkpoint()
        buy,sell=movement(1,10,True),movement(2,4,False)
        proof=lambda side,idx,qty,amount: {"side":side,"stock_log_indices":[idx],"b20_raw":str(qty),
                                         "same_block_pool_proof":True,"usdc_raw":str(amount)}
        inventory, rows=account(WALLET,state["inventory"],[sell,buy,deepcopy(buy)],
            {buy["tx"]:{TOKEN:proof("BUY",1,10,17)},sell["tx"]:{TOKEN:proof("SELL",2,4,13)}},
            {TOKEN:"9"},{TOKEN:META})
        self.assertEqual(len(rows),2)
        self.assertEqual(rows[1]["unknown_basis_raw"],"3")
        self.assertIsNone(rows[1]["realized_usdc_raw_exact"])
        self.assertEqual(inventory[TOKEN]["lots"][0]["basis"],"153/10")
        with self.assertRaisesRegex(ValueError,"Conflicting duplicate"):
            account(WALLET,state["inventory"],[buy,{**buy,"raw":"11"}],{},{TOKEN:"13"},{TOKEN:META})

    def test_fifo_prices_only_the_sale_after_unknown_lots_are_consumed(self):
        buy, outflow, sell = movement(1,10,True), movement(2,3,False), movement(3,5,False)
        proofs = {buy["tx"]:{TOKEN:{"side":"BUY","stock_log_indices":[1],"b20_raw":"10",
                                   "same_block_pool_proof":True,"usdc_raw":"17"}},
                  sell["tx"]:{TOKEN:{"side":"SELL","stock_log_indices":[3],"b20_raw":"5",
                                     "same_block_pool_proof":True,"usdc_raw":"12"}}}
        _, rows = account(WALLET,checkpoint()["inventory"],[buy,outflow,sell],proofs,{TOKEN:"5"},{TOKEN:META})
        self.assertIsNone(rows[1]["realized_usdc_raw_exact"])
        self.assertEqual(rows[2]["realized_usdc_raw_exact"],"7/2")

    def test_empty_window_preserves_raw_lots_when_multiplier_changes(self):
        opening = checkpoint()["inventory"]
        inventory, rows = account(WALLET,opening,[],{},{TOKEN:"3"},
                                  {TOKEN:{**META,"multiplier_wad":str(2*10**18)}})
        self.assertEqual(rows,[])
        self.assertEqual(inventory[TOKEN]["lots"],opening[TOKEN]["lots"])
        self.assertEqual(inventory[TOKEN]["display_raw"],"6")

    def test_missing_raw_log_rejects_indexed_candidate(self):
        analysis=RUNNER["analyze_interval"]
        target={"block":101,"hash":TARGET}
        state=checkpoint()
        class Provider:
            def fresh_interval(self):
                pass
        settings={"versions":state["versions"],"registry_trust":{},"catalog":{bytes.fromhex(TOKEN[2:])}}
        stubs={"canonical":lambda *args:{}, "header_chain":lambda *args:{101:TARGET}, "registry_identity":lambda *args:[]}
        with patch.dict(analysis.__globals__,stubs):
            with patch.object(RUNNER["rpc"],"collect_wallet",return_value={"records":[movement(1,2,True)]}), \
                 patch.object(RUNNER["rpc"],"raw_wallet",return_value={"complete":True,"rows":[]}):
                with self.assertRaisesRegex(ValueError,"indexed/raw parity"):
                    analysis(Provider(),state,target,settings)

    def test_collector_requires_both_terminal_page_cursors(self):
        from datetime import datetime,timezone
        rpc=RUNNER["rpc"]
        out=movement(1,2,False)
        into=movement(2,3,True)
        def item(row):
            return {"hash":row["tx"],"uniqueId":row["tx"]+":log:"+str(row["log_index"]),
                    "category":"erc20","blockNum":hex(row["block"]),"from":row["from"],"to":row["to"],
                    "rawContract":{"address":TOKEN,"value":hex(int(row["raw"])),"decimal":"0x08"},
                    "metadata":{"blockTimestamp":datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}}

        class Pilot:
            def __init__(self,fail=False):
                self.calls=[]
                self.fail=fail
            def rpc(self,provider,label,method,params):
                [q]=params
                self.calls.append(q)
                if "fromAddress" in q and not q.get("pageKey"):
                    page={"transfers":[item(out)],"pageKey":"next"}
                elif "fromAddress" in q:
                    page={"transfers":[],"pageKey":"next"} if self.fail else {"transfers":[]}
                else:
                    page={"transfers":[item(into)]}
                return {"id":len(self.calls),"result":page}

        pilot=Pilot()
        scan=rpc.collect_wallet(pilot,"test",WALLET,101,101,{bytes.fromhex(TOKEN[2:])},1)
        self.assertEqual(len(scan["directions"]["fromAddress"]["pages"]),2)
        self.assertEqual(len(scan["records"]),2)
        self.assertEqual(pilot.calls[1]["pageKey"],"next")
        with self.assertRaisesRegex(ValueError,"nonterminal cursor"):
            rpc.collect_wallet(Pilot(True),"test",WALLET,101,101,{bytes.fromhex(TOKEN[2:])},1)


if __name__=="__main__":
    unittest.main()
