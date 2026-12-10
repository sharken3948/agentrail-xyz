"""Bounded, read-only Base evidence pilot. Outputs are independent of Phases 1 and 2."""
from collections import Counter, defaultdict
from fractions import Fraction
from hashlib import sha256
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, HTTPRedirectHandler, build_opener
import fcntl
import json
import os
import re
import sys
import time

from wallet_baseline_analysis import (
    FACTORIES, METADATA, REGISTRY, SWAP, TRANSFER, UNISWAP, USDC, WALLET_KEY, ZERO,
    abi_word, acquire, address_word, binding_at_position, classify_settlement, consume,
    display_shares_raw, pool_attestation, require, transfer,
)

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / ".agentrail/data"
OUT = DATA / "wallet-refresh-phase3"
PANDA = "0x3e1fe6c4e81b9f59912b0b9074e71dd2f1a61919"
FIXTURE = (60967954, 60968202)
PAGE_LIMIT = 8
RPC_LIMIT = 90
UPGRADED = "0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b"
COSTS = {"eth_chainId": 0, "eth_getBlockByNumber": 20, "eth_getTransactionReceipt": 20,
         "eth_getTransactionByHash": 20, "eth_call": 26, "eth_getLogs": 60,
         "alchemy_getAssetTransfers": 120}


def load(path):
    return json.loads(path.read_bytes())


def jsonl(path):
    return [json.loads(line) for line in path.read_bytes().splitlines()]


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def save(name, value):
    with (OUT / name).open("x") as file:
        json.dump(value, file, indent=2, sort_keys=True)
        file.write("\n")


def verified_phase(name):
    folder = DATA / name
    for line in (folder / "SHA256SUMS").read_text().splitlines():
        checksum, name = line.split("  ", 1)
        require(digest(folder / name) == checksum, f"Phase input digest mismatch: {name}")
    return folder


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def alchemy_api_key():
    key = os.environ.get("ALCHEMY_API_KEY")
    if not key:
        match = re.search(r"^\s*(?:export\s+)?ALCHEMY_API_KEY\s*=\s*([^\r\n]+)",
                          (ROOT / ".env.local").read_text(), re.M)
        key = match[1].strip().strip("'\"") if match else None
    require(key and re.fullmatch(r"[\w-]+", key), "Alchemy credential unavailable")
    return key


class Pilot:
    def __init__(self):
        key = alchemy_api_key()
        self.key = key
        self.urls = {"alchemy": "https://base-mainnet.g.alchemy.com/v2/" + key,
                     "publicnode": "https://base-rpc.publicnode.com", "base-public": "https://mainnet.base.org"}
        self.opener = build_opener(NoRedirect)
        self.path = OUT / "rpc-evidence.jsonl"
        previous = jsonl(self.path) if self.path.exists() else []
        attempts = {row["id"]: row for row in previous if row["phase"] == "attempt"}
        self.request_count = len(attempts)
        self.cached = {self.cache_key(row["provider"], row["method"], attempts[row["id"]]["params"]): row
                       for row in previous if row["phase"] == "result" and not row["error"]}

    @staticmethod
    def cache_key(provider, method, params):
        return (provider, method, json.dumps(params, sort_keys=True, separators=(",", ":")))

    def record(self, row):
        with self.path.open("a") as file:
            file.write(json.dumps(row, separators=(",", ":")).replace(self.key, "[redacted]") + "\n")
            file.flush()

    def rpc(self, provider, label, method, params=None, optional=False):
        params = params or []
        cache_key = self.cache_key(provider, method, params)
        if cache_key in self.cached:
            return self.cached[cache_key]
        require(self.request_count < RPC_LIMIT, "Pilot RPC cap reached")
        self.request_count += 1
        rid = self.request_count
        common = {"id": rid, "provider": provider, "label": label, "method": method}
        self.record({**common, "phase": "attempt", "params": params})
        payload = json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}).encode()
        request = Request(self.urls[provider], data=payload, headers={"content-type": "application/json"})
        status, body, result, error = None, b"", None, None
        start = time.monotonic()
        try:
            try:
                response = self.opener.open(request, timeout=10)
            except HTTPError as failure:
                response = failure
            with response:
                status, body = response.status, response.read(1_500_001)
            require(len(body) <= 1_500_000, "Response byte cap exceeded")
            reply = json.loads(body)
            if status != 200 or "error" in reply:
                issue = reply.get("error") or {}
                error = {"code": issue.get("code", "HTTP_" + str(status)),
                         "message": str(issue.get("message", ""))[:500]}
            elif reply.get("id") != rid or "result" not in reply or reply["result"] is None:
                error = {"code": "MISSING_OR_MISMATCHED_RESULT"}
            else:
                result = reply["result"]
        except URLError as failure:
            error = {"code": type(failure.reason).__name__,
                     "errno": getattr(failure.reason, "errno", None)}
        except (OSError, ValueError) as failure:
            error = {"code": type(failure).__name__}
        row = {**common, "phase": "result", "status": status, "response_bytes": len(body),
               "elapsed_ms": round((time.monotonic()-start)*1000), "error": error, "result": result}
        self.record(row)
        if not error:
            self.cached[cache_key] = row
        if error and not optional:
            raise ValueError(f"{label}: {error['code']}")
        return row

    def header(self, provider, label, block, optional=False):
        tag = hex(block) if isinstance(block, int) else block
        row = self.rpc(provider, label, "eth_getBlockByNumber", [tag, False], optional)
        if row["error"]:
            return None
        result = row["result"]
        number = int(result["number"], 16)
        require(not isinstance(block, int) or number == block, "Header height mismatch")
        return {"block": number, "hash": result["hash"], "parent_hash": result["parentHash"],
                "timestamp_unix": int(result["timestamp"], 16), "receipts_root": result["receiptsRoot"],
                "state_root": result["stateRoot"], "rpc_id": row["id"]}

    def logs(self, provider, label, lo, hi, topics, address=None, optional=False):
        params = {"fromBlock": hex(lo), "toBlock": hex(hi), "topics": topics}
        if address:
            params["address"] = address
        return self.rpc(provider, label, "eth_getLogs", [params], optional)

    def read(self, label, address, data, header):
        return self.rpc("alchemy", label, "eth_call", [{"to": address, "data": data},
                        {"blockHash": header["hash"], "requireCanonical": True}])


# Reuse the collector's archived record parser and its (tx hash, log index) identity.
sys.path.insert(0, str(DATA / "b20"))
from collect import row_from  # noqa: E402
sys.path.pop(0)


def collect_wallet(pilot, label, wallet, lo, hi, tokens, size, *,
                   max_pages=PAGE_LIMIT, deduplicate=False, check_capacity=None, batch_start=False):
    catalog = ["0x" + token.hex() for token in sorted(tokens)]
    result, sides = {}, {}
    common = {"category": ["erc20"], "fromBlock": hex(lo), "toBlock": hex(hi),
              "contractAddresses": catalog, "maxCount": hex(size), "withMetadata": True,
              "excludeZeroValue": False, "order": "asc"}
    directions = ("fromAddress", "toAddress")
    if batch_start:
        pilot.batch("alchemy", [(f"{label}:{direction}", "alchemy_getAssetTransfers", [{**common, direction: wallet}])
                                for direction in directions])
    for direction in directions:
        params = {**common, direction: wallet}
        cursors, side_rows, pages = set(), {}, []
        cursor, last = None, lo
        for _ in range(max_pages):
            row = pilot.rpc("alchemy", f"{label}:{direction}", "alchemy_getAssetTransfers",
                            [{**params, **({"pageKey": cursor} if cursor else {})}])
            page = row["result"]
            entries, next_key = page["transfers"], page.get("pageKey")
            require(isinstance(entries, list) and len(entries) <= size, "Invalid transfer page")
            require(next_key is None or isinstance(next_key, str) and next_key not in cursors
                    and len(next_key) < 4096 and bool(entries), "Invalid or repeated nonterminal cursor")
            require(next_key != "", "Empty nonterminal cursor")
            for entry in entries:
                tx, index, block, token, src, dst, raw, decimals, stamp = row_from(entry, tokens, lo, hi)
                tx, token, src, dst = ("0x" + value.hex() for value in (tx, token, src, dst))
                require(block >= last and (src if direction == "fromAddress" else dst) == wallet,
                        "Transfer response violated block order or wallet direction")
                item = {"tx": tx, "log_index": index, "block": block, "token": token,
                        "from": src, "to": dst, "raw": raw}
                k = (tx, index)
                require((deduplicate or k not in side_rows) and (k not in result or result[k] == item),
                        "Duplicate or conflicting transfer")
                side_rows[k] = result[k] = item
                last = block
            if check_capacity is not None:
                check_capacity(len(result), len({tx for tx, _ in result}))
            pages.append({"rpc_id": row["id"], "rows": len(entries), "has_next": bool(next_key)})
            if not next_key:
                break
            cursor = next_key
            cursors.add(cursor)
        else:
            raise ValueError("Bounded pagination did not reach a terminal page")
        sides[direction] = {"pages": pages, "count": len(side_rows), "terminal": True}
    return {"records": sorted(result.values(), key=lambda x: (x["block"], x["log_index"])),
            "directions": sides, "cross_direction_duplicates": sum(x["count"] for x in sides.values()) - len(result)}


def raw_wallet(pilot, provider, label, wallet, lo, hi, catalog, optional=False):
    return raw_wallets(pilot, provider, label, [wallet], lo, hi, catalog, optional)


def raw_wallets(pilot, provider, label, wallets, lo, hi, catalog, optional=False):
    topics = ["0x" + abi_word(wallet) for wallet in wallets]
    topic = topics[0] if len(topics) == 1 else topics
    # PublicNode requires an explicit contract filter. Alchemy's narrow
    # cross-check can filter by account topics across all emitters.
    addresses = ["0x" + token.hex() for token in sorted(catalog)] if provider == "publicnode" else None
    scans = [pilot.logs(provider, label + ":out", lo, hi, [TRANSFER, topic], addresses, optional),
             pilot.logs(provider, label + ":in", lo, hi, [TRANSFER, None, topic], addresses, optional)]
    if any(scan["error"] for scan in scans):
        return {"complete": False, "rpc_ids": [q["id"] for q in scans]}
    all_rows = {}
    for i, scan in enumerate(scans):
        for log in scan["result"]:
            if bytes.fromhex(log["address"][2:]) not in catalog:
                continue
            leg = transfer(log)
            require(leg is not None and not log.get("removed", False), "Malformed canonical token log")
            token, src, dst, raw, index = leg
            block = int(log["blockNumber"], 16)
            require(lo <= block <= hi and (src if i == 0 else dst) in wallets, "Raw log outside query bounds")
            item = {"tx": log["transactionHash"], "log_index": index, "block": block, "token": token,
                    "from": src, "to": dst, "raw": str(raw), "block_hash": log["blockHash"],
                    "transaction_index": int(log["transactionIndex"], 16)}
            k = (item["tx"], index)
            require(k not in all_rows or all_rows[k] == item, "Conflicting raw transfer identity")
            all_rows[k] = item
    return {"complete": True, "rpc_ids": [q["id"] for q in scans], "rows": sorted(
        all_rows.values(), key=lambda x:(x["block"], x["transaction_index"], x["log_index"]))}


def comparable(rows):
    return sorted([{k: x[k] for k in ("tx", "log_index", "block", "token", "from", "to", "raw")}
                   for x in rows], key=lambda x: (x["block"], x["log_index"]))


def equal_headers(a, b):
    return bool(a and b and all(a[k] == b[k] for k in ("block", "hash", "parent_hash", "timestamp_unix",
                                                     "receipts_root", "state_root")))


def wallet_read(pilot, header, agent_id):
    result = pilot.read("agentWallet:" + str(agent_id), REGISTRY, "0x00339509" + abi_word(agent_id), header)
    return address_word(result["result"]), result["id"]


def registry_topics(agents):
    words = ["0x" + abi_word(agent) for agent in agents]
    return [
        ("wallet_events", "registry:wallet-metadata", [METADATA, words, WALLET_KEY]),
        ("nft_transfers", "registry:nft-transfer", [TRANSFER, None, None, words]),
        ("upgrades", "registry:upgraded", [UPGRADED]),
    ]


def registry_events(pilot, provider, lo, hi, agents, optional=False):
    scans = [
        (key, pilot.logs(provider, label, lo, hi, topics, REGISTRY, optional))
        for key, label, topics in registry_topics(agents)
    ]
    return {"complete": all(not row["error"] for _, row in scans),
            **{key: row["result"] for key, row in scans}, "rpc_ids": [row["id"] for _, row in scans]}


def position_binding(opening, events, agent, row):
    require(events["complete"] and not events["upgrades"], "Registry history unavailable or upgraded")
    target = "0x" + abi_word(agent)
    changes = []
    for is_metadata, logs in [(True, events["wallet_events"]), (False, events["nft_transfers"])]:
        for log in logs:
            if log["topics"][1 if is_metadata else 3] != target:
                continue
            block = int(log["blockNumber"], 16)
            position = (int(log["transactionIndex"], 16), int(log["logIndex"], 16))
            require(not log.get("removed") and log["address"] == REGISTRY, "Malformed registry event")
            if is_metadata:
                raw = bytes.fromhex(log["data"][2:])
                start = int.from_bytes(raw[:32])
                require(start == 32 and len(raw) >= 64, "Invalid agentWallet metadata")
                length = int.from_bytes(raw[start:start + 32])
                value = raw[start + 32:start + 32 + length]
                require(length in (20, 32) and len(value) == length, "Malformed agentWallet change")
                value = "0x" + value[-20:].hex()
            else:
                value = ZERO
            changes.append(((block, *position), value))
    return binding_at_position(opening, changes, (row["block"], row["transaction_index"], row["log_index"]), True)


def pool_proofs(pilot, at, receipt):
    pools, refs = {}, {}
    for pool in sorted({log["address"] for log in receipt["logs"] if log["topics"] and log["topics"][0] == SWAP}):
        identity = [pilot.read("pool:" + name, pool, selector, at) for name, selector in (
            ("factory", "0xc45a0155"), ("token0", "0x0dfe1681"), ("token1", "0xd21220a7"))]
        factory, token0, token1 = [address_word(x["result"]) for x in identity]
        if factory not in FACTORIES:
            continue
        uni = factory == UNISWAP
        parameter = pilot.read("pool:parameter", pool, "0xddca3f43" if uni else "0xd0c93a7c", at)
        mapping = ("0x1698ee82" if uni else "0x28af8d0b") + "".join(
            map(abi_word, (token0, token1, int(parameter["result"], 16))))
        verified = pilot.read("pool:factory-map", factory, mapping, at)
        evidence = [*identity, parameter, verified]
        # pool_attestation checks the full original RPC arguments.
        refs[pool] = [row["id"] for row in evidence]
        proof = {"factory": factory, "token0": token0, "token1": token1, "evidence_ids": refs[pool]}
        calls = {row["id"]: row for row in evidence}
        if any("params" not in row for row in evidence):
            by_id = {x["id"]: x for x in jsonl(pilot.path) if x["phase"] == "attempt"}
            calls = {row["id"]: {**row, "params": by_id[row["id"]]["params"]} for row in evidence}
        pools[pool] = pool_attestation(pool, proof, calls)
    return pools, refs


def normalized_receipt(value):
    keys = ("transactionHash", "transactionIndex", "blockHash", "blockNumber", "status", "from", "to",
            "logsBloom", "gasUsed", "cumulativeGasUsed", "effectiveGasPrice")
    return {**{key: value.get(key) for key in keys}, "logs": [
        {key: log.get(key, False if key == "removed" else None) for key in (
            "address", "topics", "data", "logIndex", "blockHash", "blockNumber", "transactionHash",
            "transactionIndex", "removed")} for log in value["logs"]
    ]}


def asset_state(pilot, token, wallet, at):
    balance = pilot.read("balanceOf", token, "0x70a08231" + abi_word(wallet), at)
    multiplier = pilot.read("multiplier", token, "0x1b3ed722", at)
    decimals = pilot.read("decimals", token, "0x313ce567", at)
    dec = int(decimals["result"], 16)
    mult = int(multiplier["result"], 16)
    require(0 <= dec <= 255 and mult > 0, "Invalid token scaling")
    return {"raw": int(balance["result"], 16), "multiplier_wad": mult, "decimals": dec,
            "rpc_ids": [balance["id"], multiplier["id"], decimals["id"]]}


def prove_receipts(pilot, raw, wallet, known_bindings, events, independent=True, max_receipts=4):
    grouped = defaultdict(list)
    for row in raw:
        grouped[row["tx"]].append(row)
    require(len(grouped) <= max_receipts, "Too many candidate receipts for this interval")
    results = []
    for tx, rows in grouped.items():
        block = rows[0]["block"]
        primary = pilot.header("alchemy", "receipt-block", block)
        second = pilot.header("publicnode", "receipt-block", block, optional=True) if independent else None
        require(primary["hash"] == rows[0]["block_hash"] and (not second or equal_headers(primary, second)),
                "Raw transfer disagrees with canonical header")
        receipt = pilot.rpc("alchemy", "receipt", "eth_getTransactionReceipt", [tx])
        peer = pilot.rpc("publicnode", "receipt", "eth_getTransactionReceipt", [tx], optional=True) if independent else None
        peer_match = bool(peer and not peer["error"])
        if peer_match:
            require(normalized_receipt(receipt["result"]) == normalized_receipt(peer["result"]), "Independent receipt mismatch")
        value = receipt["result"]
        require(value["blockHash"] == primary["hash"] and value["transactionHash"] == tx
                and int(value["blockNumber"], 16) == block and value["status"] == "0x1",
                "Receipt is not canonical and successful")
        indices = set()
        for row in rows:
            require(row["block_hash"] == primary["hash"] and int(value["transactionIndex"], 16)
                    == row["transaction_index"], "Receipt position mismatch")
            leg = (row["token"], row["from"], row["to"], int(row["raw"]), row["log_index"])
            require(sum(transfer(log) == leg for log in value["logs"]) == 1,
                    "Candidate stock log is absent or duplicated in the receipt")
            if any(position_binding(opening, events, agent, row) == wallet for agent, opening in known_bindings.items()):
                indices.add(row["log_index"])
        envelope_id = None
        proofs = {}
        pool_ids = {}
        swaps = [log for log in value["logs"] if log["topics"] and log["topics"][0] == SWAP]
        has_wallet_usdc = any(log["address"] == USDC and (leg := transfer(log)) and wallet in leg[1:3]
                              for log in value["logs"])
        if 0 < len(swaps) <= 3 and indices and has_wallet_usdc:
            pools, pool_ids = pool_proofs(pilot, primary, value)
            envelope = pilot.rpc("alchemy", "envelope", "eth_getTransactionByHash", [tx])
            envelope_id = envelope["id"]
            for token in sorted({row["token"] for row in rows}):
                proofs[token] = classify_settlement(wallet, token, value, envelope["result"], indices, pools)
        results.append({"tx": tx, "block": block, "positions": sorted(indices), "canonical_header": primary,
                        "independent_header": second, "receipt_rpc_id": receipt["id"],
                        "independent_receipt_rpc_id": peer["id"] if peer else None, "independent_receipt_matches": peer_match,
                        "envelope_rpc_id": envelope_id, "pool_rpc_ids": pool_ids,
                        "classification": proofs, "unresolved": not any(x.get("side") for x in proofs.values())})
    return results


def replay_inventory(wallet, raw, receipts, assets):
    result = {}
    for token, (opening, closing) in assets.items():
        lots = []
        if opening["raw"]:
            acquire(lots, "opening checkpoint", opening["raw"], None)
        require(opening["decimals"] == closing["decimals"], "Token decimals changed in replay")
        baseline = opening["raw"]
        entries = []
        for row in (r for r in raw if r["token"] == token):
            quantity = int(row["raw"])
            if row["from"] == row["to"] or not quantity:
                continue
            receipt = next(r for r in receipts if r["tx"] == row["tx"])
            proof = receipt["classification"].get(token, {})
            exact_leg = (proof.get("stock_log_indices") == [row["log_index"]]
                         and proof.get("b20_raw") == row["raw"])
            side = proof.get("side") if exact_leg else None
            if row["to"] == wallet:
                cost = Fraction(int(proof["usdc_raw"])) if side == "BUY" else None
                acquire(lots, [row["tx"], row["log_index"]], quantity, cost)
                baseline += quantity
                entries.append({"tx": row["tx"], "action": side or "unclassified_acquisition", "raw": str(quantity),
                                "basis_usdc_raw_exact": str(cost) if cost is not None else None})
            else:
                cost, unknown, unmatched, allocations = consume(lots, quantity)
                baseline -= quantity
                require(unmatched == 0, "FIFO lot underflow")
                profit = Fraction(int(proof["usdc_raw"])) - cost if side == "SELL" and not unknown else None
                entries.append({"tx": row["tx"], "action": side or "unclassified_outflow", "raw": str(quantity),
                                "unknown_basis_raw": str(unknown), "allocations": allocations,
                                "pnl_before_network_fees_usdc_raw_exact": str(profit) if profit is not None else None})
        require(baseline == closing["raw"] == sum(lot["raw"] for lot in lots), "Closing balance mismatch")
        result[token] = {"opening": opening, "closing": closing, "reconciled": True, "entries": entries,
                         "closing_display_raw": display_shares_raw(closing["raw"], closing["multiplier_wad"]),
                         "closing_lots": [{**lot, "raw": str(lot["raw"]), "basis": str(lot["basis"])
                                          if lot["basis"] is not None else None} for lot in lots]}
    return result


def fixture_raw(pilot, label, wallet, lo, hi, catalog, observed):
    peer = raw_wallet(pilot, "publicnode", label + ":observed-assets", wallet, lo, hi, observed, optional=True)
    raw = raw_wallet(pilot, "base-public", label, wallet, lo, hi, catalog, optional=True)
    if raw["complete"]:
        return raw, {"provider": "base-public", "contracts": len(catalog)}, peer
    require(peer["complete"], "Independent fixture asset raw-log comparison could not complete")
    return peer, {"provider": "publicnode", "contracts": len(observed)}, peer


def historical(pilot, phase1, catalog):
    lo, hi = FIXTURE
    expected_flow = [{**r, "tx": r["transaction_hash"], "log_index": r["index"],
                      "from": r["src"], "to": r["dst"], "raw": str(r["raw"])}
                     for r in jsonl(DATA / "trading-performance/local_b20_wallet_inventory_flows.jsonl")
                     if lo <= r["block"] <= hi and PANDA in (r["src"], r["dst"])]
    expected_trade = next(r for r in jsonl(phase1 / "classification_replay.jsonl")
                          if r["wallet"] == PANDA and lo <= r["block"] <= hi and r["expected"]["side"] == "BUY")
    opening = pilot.header("alchemy", "fixture-opening", lo-1)
    closing = pilot.header("alchemy", "fixture-closing", hi)
    first_hash = pilot.header("publicnode", "fixture-opening", lo-1, optional=True)
    last_hash = pilot.header("publicnode", "fixture-closing", hi, optional=True)
    require(not first_hash or equal_headers(opening, first_hash), "Historical opening header mismatch")
    require(not last_hash or equal_headers(closing, last_hash), "Historical closing header mismatch")
    indexed = collect_wallet(pilot, "fixture-paged", PANDA, lo, hi, catalog, 1)
    require(any(len(d["pages"]) > 1 for d in indexed["directions"].values()), "Live indexed fixture did not paginate")
    wide_size = collect_wallet(pilot, "fixture-dupe-larger-page", PANDA, lo, hi, catalog, 50)
    observed_tokens = {x["token"] for x in expected_flow}
    filtered = collect_wallet(pilot, "fixture-positive-contract-filter", PANDA, lo, hi,
                              {bytes.fromhex(x[2:]) for x in observed_tokens}, 50)
    nonmember = next(token for token in sorted(catalog) if "0x" + token.hex() not in observed_tokens)
    excluded = collect_wallet(pilot, "fixture-negative-contract-filter", PANDA, lo, hi, {nonmember}, 50)
    raw, raw_provider, independent_asset_raw = fixture_raw(pilot, "fixture-raw", PANDA, lo, hi, catalog,
        {bytes.fromhex(x[2:]) for x in observed_tokens})
    require(comparable(raw["rows"]) == comparable(expected_flow) == indexed["records"]
            == wide_size["records"] == filtered["records"] and not excluded["records"],
            "Candidate discovery parity mismatch against raw and archived evidence")
    keys = {(r["tx"], r["log_index"]): r for r in indexed["records"]}
    for row in wide_size["records"]:
        require(keys[(row["tx"], row["log_index"])] == row, "Replayed candidate conflicts with original")
        keys[(row["tx"], row["log_index"])] = row
    require(len(keys) == len(raw["rows"]), "Duplicate processing changed the candidate set")
    overlap = []
    for block in sorted({x["block"] for x in raw["rows"]}):
        near = raw_wallet(pilot, "alchemy", "fixture-alchemy-raw-overlap", PANDA, block, block, catalog)
        require(comparable([x for x in raw["rows"] if x["block"] == block]) == comparable(near["rows"]),
                "Alchemy raw overlap disagrees with canonical fixture")
        overlap.append(near)
    events = registry_events(pilot, "publicnode", lo, hi, [98568], optional=True)
    require(events["complete"] and not events["upgrades"], "Full fixture registry log traversal unavailable")
    wallet_before, before_ref = wallet_read(pilot, opening, 98568)
    wallet_after, after_ref = wallet_read(pilot, closing, 98568)
    require(wallet_before == PANDA == wallet_after, "Registry anchors do not bind Panda")
    receipts = prove_receipts(pilot, raw["rows"], PANDA, {98568: wallet_before}, events)
    buy = next(r for r in receipts if r["tx"] == expected_trade["tx"])
    proof = buy["classification"][expected_trade["asset"]]
    require(all(proof[k] == v for k, v in expected_trade["expected"].items()) and proof["same_block_pool_proof"],
            "Exact BUY settlement did not reproduce archived result")
    require(all(position_binding(wallet_before, events, 98568, r) == PANDA for r in raw["rows"]),
            "Fixture transfer positions do not bind Panda")
    # The fixture has no candidate mutations. An exact block-end call is an
    # independent state check on the event-derived position.
    bound_buy, buy_binding_ref = wallet_read(pilot, buy["canonical_header"], 98568)
    require(bound_buy == PANDA and not events["wallet_events"] and not events["nft_transfers"],
            "Archived BUY needs additional same-block position proof")
    assets = {token: (asset_state(pilot, token, PANDA, opening), asset_state(pilot, token, PANDA, closing))
              for token in observed_tokens}
    inventory = replay_inventory(PANDA, raw["rows"], receipts, assets)
    return {"wallet": PANDA, "historical_fixture_only": True, "interval": [lo, hi], "opening": opening,
            "closing": closing, "independent_boundaries": {"opening": first_hash, "closing": last_hash},
            "indexed": indexed, "larger_page_repeat": wide_size, "positive_filter": filtered,
            "negative_filter": {"contract": "0x" + nonmember.hex(), "result": excluded},
            "duplicate_replay": {"inputs": len(indexed["records"]) + len(wide_size["records"]),
                                 "unique": len(keys), "conflicts": 0},
            "raw_provider": raw_provider, "raw": raw, "independent_asset_raw": independent_asset_raw,
            "alchemy_raw_overlap": overlap, "raw_matches_local_archive": True,
            "registry": {"known_id": 98568, "opening_wallet": wallet_before, "closing_wallet": wallet_after,
                         "rpc_ids": [before_ref, after_ref, buy_binding_ref], "events": events},
            "receipts": receipts, "verified_buy": proof, "inventory": inventory}


MULTICALL = "0xca11bde05977b3631167028862be2a173976ca11"


def aggregate_data(calls):
    entries = []
    for target, calldata in [(MULTICALL, "0x42cbb15c"), *calls]:
        body = calldata[2:]
        size = len(body) // 2
        entries.append(abi_word(target) + abi_word(1) + abi_word(96) + abi_word(size)
                       + body.ljust((len(body) + 63) // 64 * 64, "0"))
    offsets = []
    pos = len(entries) * 32
    for entry in entries:
        offsets.append(abi_word(pos))
        pos += len(entry) // 2
    return "0x82ad56cb" + abi_word(32) + abi_word(len(entries)) + "".join(offsets + entries)


def aggregate_result(result, block, count):
    data = bytes.fromhex(result[2:])
    num = lambda pos: int.from_bytes(data[pos:pos+32])
    at = num(0)
    require(at == 32 and num(at) == count + 1, "Aggregate result count mismatch")
    array = at + 32
    values = []
    for i in range(count + 1):
        item = array + num(array + i * 32)
        address = item + num(item + 32)
        size = num(address)
        require(item < len(data) and address + 32 + size <= len(data), "Invalid aggregate result offset")
        value = data[address + 32:address + 32 + size]
        values.append("0x" + value.hex() if num(item) == 1 and size == 32 else None)
    require(values[0] is not None and int(values[0], 16) == block, "Aggregate result block mismatch")
    return values[1:]


def read_relationships(pilot, at, agent_ids):
    result, refs = {}, []
    for offset in range(0, len(agent_ids), 70):
        ids = agent_ids[offset:offset+70]
        calls = [(REGISTRY, selector + abi_word(agent)) for agent in ids
                 for selector in ("0x6352211e", "0x00339509")]
        item = pilot.read("cohort-registry", MULTICALL, aggregate_data(calls), at)
        values = aggregate_result(item["result"], at["block"], len(calls))
        for i, agent in enumerate(ids):
            owner, wallet = [address_word(v) if v is not None else None for v in values[i*2:i*2+2]]
            result[agent] = {"owner": owner, "agent_wallet": wallet}
        refs.append(item["id"])
    return result, refs


def read_balances(pilot, at, wallet, tokens, group_size=145):
    assets, refs = {}, []
    for offset in range(0, len(tokens), group_size):
        group = tokens[offset:offset+group_size]
        calls = [(token, "0x70a08231" + abi_word(wallet)) for token in group]
        item = pilot.read("forward-catalog-balances", MULTICALL, aggregate_data(calls), at)
        values = aggregate_result(item["result"], at["block"], len(calls))
        assets.update((token, str(int(value, 16)) if value is not None else None)
                      for token, value in zip(group, values))
        refs.append(item["id"])
    return assets, refs


def forward(pilot, phase2, finalized, catalog):
    base = phase2["finalized"]
    from_block = base["block"] + 1
    # Stay near the previously verified forward checkpoint. The interval
    # never jumps over blocks if the latest finalized head has moved farther.
    end_block = min(base["block"] + 5000, finalized["block"])
    require(end_block >= from_block, "No new finalized interval")
    first = pilot.header("publicnode", "phase2-anchor", base["block"], optional=True)
    end = finalized if end_block == finalized["block"] else pilot.header("alchemy", "forward-end", end_block)
    peer = pilot.header("publicnode", "forward-end", end_block, optional=True)
    require(first and first["hash"] == base["hash"] and equal_headers(end, peer), "Forward anchors not independently confirmed")
    ids = sorted({r["id"] for w in phase2["wallets"] for r in w["binds"]})
    events = registry_events(pilot, "publicnode", from_block, end_block, ids, optional=True)
    require(events["complete"] and not events["upgrades"], "Forward registry interval did not complete")
    addresses = [w["wallet"] for w in phase2["wallets"]]
    wide = {addr: collect_wallet(pilot, "forward-index", addr, from_block, end_block, catalog, 2)
            for addr in addresses}
    wide_interval = [from_block, end_block]
    raw_provider = "base-public"
    scan = raw_wallets(pilot, raw_provider, "forward-all-wallets", addresses, from_block, end_block, catalog, optional=True)
    if not scan["complete"]:
        end_block = min(from_block + 7, end_block)
        raw_provider = "alchemy"
        scan = raw_wallets(pilot, raw_provider, "forward-localized", addresses, from_block, end_block, catalog)
        end = pilot.header("alchemy", "forward-localized-end", end_block)
        peer = pilot.header("publicnode", "forward-localized-end", end_block, optional=True)
        require(equal_headers(end, peer), "Forward localized header mismatch")
    require(scan["complete"], "Forward raw coverage unavailable")
    close, state_refs = read_relationships(pilot, end, ids)
    tokens = ["0x" + token.hex() for token in sorted(catalog)]
    wallets = []
    for w in phase2["wallets"]:
        addr = w["wallet"]
        start = {b["id"]: b["atCheckpoint"]["agentWallet"] for b in w["binds"]}
        index = wide[addr]
        wallet_logs = [x for x in scan["rows"] if addr in (x["from"], x["to"])]
        require(comparable(wallet_logs) == [r for r in index["records"] if r["block"] <= end_block],
                "Forward indexed/raw completeness mismatch")
        read, balance_refs = read_balances(pilot, end, addr, tokens, group_size=len(tokens))
        old = w["inventory"]["closing"]
        calculated = {token: int(raw) for token, raw in old.items()}
        for row in wallet_logs:
            calculated[row["token"]] += (int(row["raw"]) if row["to"] == addr else 0) - (int(row["raw"]) if row["from"] == addr else 0)
        require(read == {k: str(v) for k, v in calculated.items()}, "Forward all-catalog balance mismatch")
        require(all(position_binding(start[i], events, i, {"block": end_block,
                    "transaction_index": 2**31, "log_index": 2**31}) == close[i]["agent_wallet"] == addr
                    and close[i]["owner"] not in [None, ZERO]
                    for i in start), "Forward known binding changed or did not reconcile")
        receipts = prove_receipts(pilot, wallet_logs, addr, start, events) if wallet_logs else []
        wallets.append({"wallet": addr, "wider_indexed": index, "raw_logs": wallet_logs, "balances_match": True,
                        "balance_rpc_ids": balance_refs, "closing_positive": {k: v for k, v in read.items() if v != "0"},
                        "bindings": {i: close[i] for i in start}, "receipts": receipts,
                        "inventory_outcome": "unchanged" if not wallet_logs else "raw deltas reconciled; scoped FIFO review required"})
    return {"interval": [from_block, end_block], "phase2_anchor": base, "peer_phase2_header": first,
            "endpoint": end, "independent_endpoint": peer, "registry": events,
            "wallet_state_rpc_ids": state_refs, "wallets": wallets, "indexed_probe_interval": wide_interval,
            "raw_provider": raw_provider, "raw_rpc_ids": scan["rpc_ids"],
            "live_activity_found": any(w["raw_logs"] for w in wallets),
            "checkpoint_coverage_complete": all(not w["raw_logs"] for w in wallets)}


def screen_cohort(pilot, finalized, phase1, phase2):
    records = jsonl(phase1 / "wallet_baselines.jsonl")
    checkpointed = {w["wallet"] for w in phase2["wallets"] if w["checkpointCandidate"]}
    ids = sorted({i for w in records for i in w["agent_ids"]})
    bindings, refs = read_relationships(pilot, finalized, ids)
    wallets = []
    for row in records:
        wallet = row["wallet"]
        relationships = []
        for i in row["agent_ids"]:
            state = bindings[i]
            current = state["agent_wallet"]
            status = ("rpc_unresolved" if current is None or state["owner"] in [None, ZERO] else
                      "wallet_unset" if current == ZERO else "matches" if current == wallet else "different_wallet")
            relationships.append({"agent_id": i, "status": status, **state})
        wallets.append({"wallet": wallet, "relationships": relationships, "new_agent_discovery": "unresolved",
                        "phase2_checkpointed": wallet in checkpointed,
                        "needs_initial_435_contract_inventory": wallet not in checkpointed,
                        "forward_status": "phase2_checkpoint_established" if wallet in checkpointed else
                        "requires_full_catalog_checkpoint" if any(r["status"] == "matches" for r in relationships)
                        else "no_current_match_among_known_ids; broader_discovery_unresolved"})
    return {"current_state_finalized": finalized, "registry_rpc_ids": refs, "unique_known_ids_screened": len(ids),
            "historical_wallet_agent_pairs_screened": sum(len(w["relationships"]) for w in wallets),
            "wallets": wallets}


def usage(pilot):
    rows = jsonl(pilot.path)
    results = {r["id"]:r for r in rows if r["phase"] == "result"}
    providers = {}
    for provider in pilot.urls:
        subset = [r for r in rows if r["phase"] == "attempt" and r["provider"] == provider]
        wire = [results[r["id"]] for r in subset if r["id"] in results]
        providers[provider] = {"attempts": len(subset), "responses": sum(r["status"] is not None for r in wire),
                               "successes": sum(not r["error"] for r in wire), "methods": Counter(r["method"] for r in subset),
                               "response_bytes": sum(r["response_bytes"] for r in wire),
                               "serial_rpc_elapsed_ms": sum(r["elapsed_ms"] for r in wire),
                               "errors": [{k:r[k] for k in ("id","label","method","status","error")}
                                          for r in wire if r["error"]]}
        if provider == "alchemy":
            providers[provider]["method_weight_cu_attempts"] = sum(COSTS[r["method"]] for r in subset)
            providers[provider]["method_weight_cu_successes"] = sum(COSTS[r["method"]] for r in wire if not r["error"])
            providers[provider]["billed_cu"] = None
    return {"hard_cap": RPC_LIMIT, "attempts": pilot.request_count, "providers": providers}


def main():
    OUT.mkdir(exist_ok=True)
    phase1 = verified_phase("wallet-refresh-phase1")
    phase2_folder = verified_phase("wallet-refresh-phase2")
    old = load(phase2_folder / "checkpoints.json")
    catalog_path = DATA / "b20/contracts-8453.json"
    require(digest(catalog_path) == old["versions"]["catalogSha256"], "Pinned catalog mismatch")
    catalog = {bytes.fromhex(k[2:]) for k in load(catalog_path)}
    require(len(catalog) == 435, "Wrong catalog size")
    started = time.monotonic()
    with (OUT / ".run.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        pilot = Pilot()
        usage_file = ("rpc-usage-final-pass.json" if "--final-pass" in sys.argv[1:]
                      else "rpc-usage-resume.json" if "--resume" in sys.argv[1:] else "rpc-usage.json")
        require(not (OUT / usage_file).exists(), "This pilot pass has already run")
        status = {}
        try:
            chain = pilot.rpc("alchemy", "chain", "eth_chainId")
            require(chain["result"] == "0x2105", "Alchemy is not Base Mainnet")
            head = pilot.header("alchemy", "finalized", "finalized")
            peer = pilot.rpc("publicnode", "chain", "eth_chainId", optional=True)
            require(peer["error"] or peer["result"] == "0x2105", "Second provider is not Base Mainnet")
        except ValueError:
            # Leave the metered journal open for a network-authorized retry.
            print(json.dumps(usage(pilot)))
            raise

        tasks = [
            ("historical-replay.json", lambda: historical(pilot, phase1, catalog)),
            ("cohort-screen.json", lambda: screen_cohort(pilot, head, phase1, old)),
            ("live-forward.json", lambda: forward(pilot, old, head, catalog)),
        ]
        for name, run in tasks:
            try:
                path = OUT / name
                if not path.exists():
                    save(name, run())
                status[name] = "completed"
            except (ValueError, KeyError, TimeoutError) as failure:
                status[name] = str(failure).replace(pilot.key, "[redacted]")
        save(usage_file, {**usage(pilot), "elapsed_seconds": round(time.monotonic() - started, 3),
                          "finalized_header_at_start": head, "deliverables": status})
        print(json.dumps(usage(pilot), indent=2))
        print(json.dumps(status, indent=2))


if __name__ == "__main__":
    try:
        main()
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
