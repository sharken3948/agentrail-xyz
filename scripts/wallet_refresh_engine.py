"""Local checkpoint persistence and conservative forward FIFO accounting."""
from contextlib import contextmanager
from fractions import Fraction
from hashlib import sha256
import json
import re
import sqlite3

from wallet_baseline_analysis import acquire, consume, display_shares_raw, require, ZERO

MAX_BLOCKS = 10
MAX_TRANSFER_LOGS = 32
SCHEMA_VERSION = 1
HEADER_HASH = re.compile(r"0x[0-9a-f]{64}")


def encoded(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def digest(value):
    return sha256(encoded(value).encode()).hexdigest()


class CheckpointMismatch(ValueError):
    pass


class Store:
    def __init__(self, path):
        self.db = sqlite3.connect(path, isolation_level=None)
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.execute("PRAGMA synchronous = FULL")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS checkpoints (
              wallet TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL,
              PRIMARY KEY (wallet, revision)
            );
            CREATE TABLE IF NOT EXISTS wallets (
              wallet TEXT PRIMARY KEY, revision INTEGER, status TEXT NOT NULL, reason TEXT,
              FOREIGN KEY (wallet, revision) REFERENCES checkpoints(wallet, revision)
            );
            CREATE TABLE IF NOT EXISTS runs (
              id TEXT PRIMARY KEY, wallet TEXT NOT NULL REFERENCES wallets(wallet),
              revision INTEGER NOT NULL, intent TEXT NOT NULL, status TEXT NOT NULL,
              attempts INTEGER NOT NULL, error TEXT, result TEXT, result_sha256 TEXT
            );
            CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        """)

    @contextmanager
    def write(self):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield
            self.db.commit()
        except BaseException:
            self.db.rollback()
            raise

    def metadata(self, key, value=None):
        if value is not None:
            with self.write():
                self.db.execute("INSERT OR IGNORE INTO metadata VALUES (?,?)", (key, encoded(value)))
        row = self.db.execute("SELECT value FROM metadata WHERE key=?", (key,)).fetchone()
        return json.loads(row[0]) if row else None

    def current(self, wallet):
        row = self.db.execute("""
            SELECT w.revision,w.status,w.reason,c.state FROM wallets w
            LEFT JOIN checkpoints c USING(wallet,revision) WHERE wallet=?""", (wallet,)).fetchone()
        if row is None:
            return None
        revision, status, reason, state = row
        return {"wallet": wallet, "revision": revision, "status": status, "reason": reason,
                "state": json.loads(state) if state else None}

    def list(self):
        return [self.current(w) for w, in self.db.execute("SELECT wallet FROM wallets ORDER BY wallet")]

    def seed(self, state, revision=0, status="eligible"):
        wallet = state["wallet"]
        validate_state(state)
        require(wallet in state["bindings"].values(), "A seed requires a known live wallet binding")
        with self.write():
            current = self.current(wallet)
            if current is not None and current["revision"] is not None:
                return False
            self.db.execute("INSERT INTO checkpoints VALUES (?,?,?)", (wallet, revision, encoded(state)))
            self.db.execute("""
                INSERT INTO wallets VALUES (?,?,?,NULL)
                ON CONFLICT(wallet) DO UPDATE SET revision=excluded.revision,status=excluded.status,reason=NULL
            """, (wallet, revision, status))
        return True

    def confirm_cohort(self, evidence):
        with self.write():
            self.db.execute("INSERT OR REPLACE INTO metadata VALUES ('cohort_seed_confirmation',?)", (encoded(evidence),))
            self.db.execute("UPDATE wallets SET status='eligible' WHERE status='pending_anchor'")

    def failed_seed(self, wallet, reason):
        with self.write():
            self.db.execute("""
                INSERT INTO wallets VALUES (?,NULL,'ineligible',?)
                ON CONFLICT(wallet) DO UPDATE SET reason=excluded.reason
                WHERE wallets.revision IS NULL
            """, (wallet, reason))

    def run(self, run_id):
        row = self.db.execute("""
            SELECT id,status,attempts,error,result,result_sha256,intent FROM runs WHERE id=?""", (run_id,)).fetchone()
        if row is None:
            return None
        return dict(zip(("id","status","attempts","error","result","result_sha256","intent"),
                        [*row[:4], json.loads(row[4]) if row[4] else None, row[5], json.loads(row[6])]))

    def pending(self, wallet, revision):
        rows = self.db.execute("""
            SELECT id FROM runs WHERE wallet=? AND revision=? AND status IN ('running','retryable')
            ORDER BY id""", (wallet, revision)).fetchall()
        require(len(rows) <= 1, "Multiple outstanding checkpoint targets")
        return self.run(rows[0][0]) if rows else None

    def begin(self, wallet, revision, intent):
        run_id = digest([wallet, revision, intent])
        with self.write():
            existing = self.run(run_id)
            if existing and existing["status"] == "committed":
                return existing
            current = self.current(wallet)
            require(current and current["revision"] == revision and current["status"] == "eligible", "Checkpoint changed")
            outstanding = self.pending(wallet, revision)
            require(outstanding is None or outstanding["id"] == run_id, "Resume the existing pinned target")
            require(existing is None or existing["status"] in ("running","retryable"), "Target is blocked")
            self.db.execute("""
                INSERT INTO runs VALUES (?,?,?,?,'running',1,NULL,NULL,NULL)
                ON CONFLICT(id) DO UPDATE SET status='running',attempts=attempts+1,error=NULL
            """, (run_id, wallet, revision, encoded(intent)))
        return self.run(run_id)

    def fail(self, run_id, reason, quarantine=False):
        with self.write():
            row = self.run(run_id)
            if row["status"] == "committed":
                return
            self.db.execute("UPDATE runs SET status=?,error=? WHERE id=?",
                            ("blocked" if quarantine else "retryable", reason, run_id))
            if quarantine:
                self.db.execute("""
                    UPDATE wallets SET status='quarantined',reason=?
                    WHERE (wallet,revision)=(SELECT wallet,revision FROM runs WHERE id=?)
                """, (reason, run_id))

    def quarantine(self, wallet, revision, reason):
        with self.write():
            self.db.execute("UPDATE wallets SET status='quarantined',reason=? WHERE wallet=? AND revision=?",
                            (reason, wallet, revision))

    def commit(self, run_id, state, result, on_commit=None, *, max_blocks=MAX_BLOCKS):
        validate_state(state)
        with self.write():
            row = self.run(run_id)
            if row["status"] == "committed":
                require(row["result_sha256"] == digest(result), "Conflicting committed result")
                return row
            wallet, revision = self.db.execute("SELECT wallet,revision FROM runs WHERE id=?", (run_id,)).fetchone()
            current = self.current(wallet)
            intent = row["intent"]
            require(current["revision"] == revision and current["status"] == "eligible"
                    and row["status"] == "running" and state["wallet"] == wallet, "Checkpoint advanced concurrently")
            require(state["header"] == intent["target"] and result["from_block"] == current["state"]["header"]["block"] + 1
                    and result["through_block"] == state["header"]["block"]
                    and 1 <= result["through_block"] - result["from_block"] + 1 <= max_blocks
                    and result["base_hash"] == current["state"]["header"]["hash"]
                    and result["target_hash"] == state["header"]["hash"]
                    and state["versions"] == current["state"]["versions"], "Result does not match the pinned checkpoint transition")
            status = "eligible" if wallet in state["bindings"].values() else "ineligible"
            self.db.execute("INSERT INTO checkpoints VALUES (?,?,?)", (wallet, revision+1, encoded(state)))
            self.db.execute("UPDATE wallets SET revision=?,status=?,reason=? WHERE wallet=?",
                            (revision+1,status,None if status=="eligible" else "No known ID binds to this wallet at the checkpoint",wallet))
            self.db.execute("UPDATE runs SET status='committed',error=NULL,result=?,result_sha256=? WHERE id=?",
                            (encoded(result), digest(result), run_id))
            if on_commit:
                on_commit(revision + 1)
        return self.run(run_id)


def validate_state(state):
    require(state["schema_version"] == SCHEMA_VERSION and state["chain_id"] == 8453,
            "Unsupported checkpoint schema or chain")
    require(state["header"]["block"] >= 0 and HEADER_HASH.fullmatch(state["header"]["hash"]),
            "Malformed checkpoint header")
    for token, position in state["inventory"].items():
        lots = position["lots"]
        require(sum(int(lot["raw"]) for lot in lots) == int(position["balance_raw"]) > 0
                and all(int(lot["raw"]) > 0 and (lot["basis"] is None or Fraction(lot["basis"]) >= 0) for lot in lots)
                and 0 <= position["decimals"] <= 255 and int(position["multiplier_wad"]) > 0,
                f"Invalid opening inventory for {token}")


def seed_inventory(balances, token_metadata, block):
    inventory = {}
    require(all(value is not None and int(value) >= 0 for value in balances.values()), "Catalog has unavailable balances")
    for token, raw in balances.items():
        if int(raw) > 0:
            meta = token_metadata.get(token)
            require(meta and meta["decimals"] is not None and meta["multiplier_wad"] is not None,
                    f"Token metadata unavailable: {token}")
            inventory[token] = {**meta, "balance_raw": raw,
                                "lots": [{"source": ["opening",block], "raw": raw, "basis": None}]}
    return inventory


def account(wallet, previous, raw, proofs, closing, token_metadata):
    """Apply physical transfers in canonical order. Only an exact single leg can price a lot."""
    lots = {token: [{**lot, "raw": int(lot["raw"]),
                     "basis": Fraction(lot["basis"]) if lot["basis"] is not None else None}
                    for lot in position["lots"]] for token, position in previous.items()}
    rows = []
    seen = {}
    exact_trades = set()
    for item in sorted(raw, key=lambda x: (x["block"],x["transaction_index"],x["log_index"])):
        key = (item["block_hash"], item["tx"],item["log_index"])
        if key in seen:
            require(seen[key] == item, "Conflicting duplicate canonical log")
            continue
        seen[key] = item
        token, quantity = item["token"], int(item["raw"])
        require(token in closing and quantity >= 0 and wallet in (item["from"],item["to"]), "Transfer outside wallet scope")
        if not quantity or item["from"] == item["to"]:
            continue
        token_lots = lots.setdefault(token, [])
        proof = proofs.get(item["tx"], {}).get(token, {})
        single_leg = proof.get("stock_log_indices") == [item["log_index"]] and proof.get("b20_raw") == str(quantity)
        side = proof.get("side") if single_leg and proof.get("same_block_pool_proof") else None
        if side:
            require(item["tx"] not in exact_trades and side == ("BUY" if item["to"] == wallet else "SELL"),
                    "Conflicting settlement direction or transaction reused")
            exact_trades.add(item["tx"])
        row = {"tx": item["tx"], "block": item["block"], "log_index": item["log_index"],
               "token": token, "raw": str(quantity), "side": side}
        if item["to"] == wallet:
            cost = Fraction(int(proof["usdc_raw"])) if side == "BUY" else None
            acquire(token_lots, [item["block"],item["tx"],item["log_index"]], quantity, cost)
            row["basis_usdc_raw_exact"] = str(cost) if cost is not None else None
        else:
            cost, unknown, unmatched, allocations = consume(token_lots, quantity)
            require(not unmatched, "Outflow exceeds reconstructed inventory")
            profit = Fraction(int(proof["usdc_raw"])) - cost if side == "SELL" and not unknown else None
            row.update(allocations=allocations, unknown_basis_raw=str(unknown),
                       realized_usdc_raw_exact=str(profit) if profit is not None else None)
        if side:
            row["settled_usdc_raw"] = proof["usdc_raw"]
        rows.append(row)
    inventory = {}
    require(set(lots) <= set(closing), "A previously observed token is outside target catalog")
    for token, balance in closing.items():
        require(balance is not None and int(balance) >= 0, "Target catalog balance is unavailable")
        token_lots = lots.get(token, [])
        quantity = sum(lot["raw"] for lot in token_lots)
        require(quantity == int(balance), f"Raw balance does not reconcile: {token}")
        if quantity:
            meta = token_metadata.get(token)
            require(meta and meta["decimals"] is not None and meta["multiplier_wad"] is not None,
                    f"Target token metadata unavailable: {token}")
            require(token not in previous or previous[token]["decimals"] == meta["decimals"],
                    f"Token decimals changed: {token}")
            inventory[token] = {**meta,"balance_raw":balance,
                                "display_raw":str(display_shares_raw(quantity,int(meta["multiplier_wad"]))),
                                "lots":[{**lot,"raw":str(lot["raw"]),
                                         "basis":str(lot["basis"]) if lot["basis"] is not None else None} for lot in token_lots]}
    return inventory, rows
