"""Offline evidence and accounting rules for the wallet baseline audit."""
from collections import defaultdict
from fractions import Fraction
from hashlib import sha256
import json

USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
REGISTRY = "0x8004a169fb4a3325136eb29fa0ceb6d2e539a432"
ZERO = "0x" + "0" * 40
TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
SWAP = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67"
METADATA = "0x2c149ed548c6d2993cd73efe187df6eccabe4538091b33adbd25fafdb8a1468b"
WALLET_KEY = "0x2ac6109326e720d1435c0db66f7e35eda7839f52b6f1f5520a60788e132b4e39"
FACTORIES = {
    "0x5e7bb104d84c7cb9b682aac2f3d509f5f406809a",
    "0xade65c38cd4849adba595a4323a8c7ddfe89716a",
    "0xf8f2eb4940cfe7d13603dddd87f123820fc061ef",
    "0x9cb220581b91b0c83223012fe69688b92ad07a76",
    "0x33128a8fc17869897dce68ed026d694621f6fdfd",
}
UNISWAP = "0x33128a8fc17869897dce68ed026d694621f6fdfd"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def address_word(word):
    require(len(word) == 66 and word.startswith("0x" + "0" * 24), "Malformed ABI address")
    return "0x" + word[-40:]


def abi_word(value):
    return f"{value:064x}" if isinstance(value, int) else value[2:].zfill(64)


def transfer(log):
    topics = log["topics"]
    if len(topics) != 3 or topics[0] != TRANSFER or len(log["data"]) != 66:
        return None
    return (log["address"], address_word(topics[1]), address_word(topics[2]),
            int(log["data"], 16), int(log["logIndex"], 16))


def binding_at_position(opening, changes, position, complete):
    """Use a pre-block read and ordered changes when the block has mutations."""
    if not complete:
        return None
    if not changes:
        return opening
    if len({p for p, _ in changes}) != len(changes) or any(p == position for p, _ in changes):
        return None
    wallet = opening
    for change_position, value in sorted(changes):
        if change_position >= position:
            break
        wallet = value
    return wallet


def pool_attestation(pool, proof, rpc):
    factory = proof["factory"]
    require(factory in FACTORIES, "Unsupported pool factory")
    token0, token1 = proof["token0"], proof["token1"]
    require(token0 < token1, "Pool pair is unordered")
    calls = [rpc[ref] for ref in proof["evidence_ids"]]
    require(len(calls) == 5 and all(q["method"] == "eth_call" and not q["error"] for q in calls),
            "Incomplete pool proof")
    params = [q["params"] for q in calls]
    block_ref = params[0][1]
    require(isinstance(block_ref, dict) and block_ref.get("requireCanonical") is True
            and all(p[1] == block_ref for p in params)
            and proof.get("attestation_block_hash", block_ref["blockHash"]) == block_ref["blockHash"],
            "Pool reads are not pinned to one canonical block")
    is_uniswap = factory == UNISWAP
    parameter = int(calls[3]["result"], 16)
    mapping = ("0x1698ee82" if is_uniswap else "0x28af8d0b") + "".join(map(abi_word, (token0, token1, parameter)))
    selectors = ["0xc45a0155", "0x0dfe1681", "0xd21220a7", "0xddca3f43" if is_uniswap else "0xd0c93a7c", mapping]
    require([p[0] for p in params] == [
        {"to": target, "data": data} for target, data in zip([pool] * 4 + [factory], selectors)
    ] and parameter > 0, "Pool calldata does not match the attested pair")
    require([address_word(calls[i]["result"]) for i in [0, 1, 2, 4]] == [factory, token0, token1, pool],
            "Pool identity or factory mapping mismatch")
    return token0, token1, block_ref["blockHash"]


def classify_settlement(wallet, token, receipt, envelope, bound_indices, pools, *, exact_pool_block=True):
    """Classify from raw RPC evidence. Missing or ambiguous evidence fails closed."""
    try:
        require(receipt["status"] == "0x1" and envelope["from"] == receipt["from"] == wallet
                and envelope["to"] == receipt["to"] and envelope["to"] not in (None, ZERO)
                and int(envelope["value"], 16) == 0
                and envelope["hash"] == receipt["transactionHash"]
                and all(envelope[k] == receipt[k] for k in ("blockHash", "blockNumber", "transactionIndex")),
                "Receipt/envelope mismatch, nonzero ETH, or unsupported wallet attribution")
        logs = receipt["logs"]
        indices = [int(log["logIndex"], 16) for log in logs]
        require(indices == sorted(set(indices)) and all(
            not log.get("removed", False) and all(log.get(key, receipt[key]) == receipt[key]
                                                for key in ("blockHash", "blockNumber", "transactionHash", "transactionIndex"))
            for log in logs), "Conflicting receipt positions")
        transfers = [leg for log in logs if (leg := transfer(log)) and leg[3] > 0]
        swap_logs = [log for log in logs if log["topics"] and log["topics"][0] == SWAP]
        require(1 <= len(swap_logs) <= 3 and len({log["address"] for log in swap_logs}) == len(swap_logs),
                "Unsupported swap count or repeated pool")
        require(not any(log["topics"] and log["topics"][0] in {
            "0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde",
            "0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c",
        } for log in logs), "Conflicting liquidity event")

        deltas = defaultdict(int)
        adjacent = defaultdict(set)
        for asset, sender, recipient, raw, _ in transfers:
            if sender == recipient:
                continue
            deltas[(asset, sender)] -= raw
            deltas[(asset, recipient)] += raw
            adjacent[(asset, sender)].add((asset, recipient))
            adjacent[(asset, recipient)].add((asset, sender))
        wallet_assets = {asset for asset, sender, recipient, _, _ in transfers if wallet in (sender, recipient)}
        require(wallet_assets == {token, USDC}, "Unexpected asset at wallet settlement boundary")
        stock, usdc = deltas[(token, wallet)], deltas[(USDC, wallet)]
        require(stock * usdc < 0, "No opposing B20 and USDC settlement")
        wallet_stock = {index for asset, sender, recipient, _, index in transfers
                        if asset == token and wallet in (sender, recipient)}
        require(wallet_stock and wallet_stock <= bound_indices, "B20 wallet legs lack historical binding evidence")

        route = []
        for log in swap_logs:
            pool = log["address"]
            require(pool in pools, "Unattested swap pool")
            token0, token1, attested_hash = pools[pool]
            require(not exact_pool_block or attested_hash == receipt["blockHash"],
                    "Pool attestation is from a different block")
            require(len(log["topics"]) == 3 and len(log["data"]) == 322, "Malformed swap event")
            raw = bytes.fromhex(log["data"][2:])
            a = int.from_bytes(raw[:32], signed=True)
            b = int.from_bytes(raw[32:64], signed=True)
            require(a * b < 0 and deltas[(token0, pool)] == a and deltas[(token1, pool)] == b
                    and pool != wallet, "Swap amounts do not match the pool's receipt transfers")
            token_in, token_out = (token0, token1) if a > 0 else (token1, token0)
            route.append((token_in, token_out))
            adjacent[(token0, pool)].add((token1, pool))
            adjacent[(token1, pool)].add((token0, pool))
        first, last = (USDC, token) if stock > 0 else (token, USDC)
        # Repeated pair edges are split fills. Distinct edges must form one path.
        stages = list(dict.fromkeys(route))
        require(stages[0][0] == first and stages[-1][1] == last
                and all(a[1] == b[0] for a, b in zip(stages, stages[1:]))
                and len({first, *(b for _, b in stages)}) == len(stages) + 1,
                "Swap path is disconnected, cyclic or ambiguous")
        pending = [(first, wallet)]
        reached = set()
        while pending:
            point = pending.pop()
            if point not in reached:
                reached.add(point)
                pending.extend(adjacent[point] - reached)
        require((last, wallet) in reached and all((a, log["address"]) in reached
                for log, (a, _) in zip(swap_logs, route)), "Receipt transfers do not connect wallet and pools")
        require(set(adjacent) <= reached, "Unrelated receipt transfers prevent isolation of one settlement")
        return {"side": "BUY" if stock > 0 else "SELL", "b20_raw": str(abs(stock)), "usdc_raw": str(abs(usdc)),
                "stock_log_indices": sorted(wallet_stock), "swap_count": len(swap_logs),
                "same_block_pool_proof": all(pools[log["address"]][2] == receipt["blockHash"] for log in swap_logs)}
    except (KeyError, TypeError, ValueError) as error:
        return {"side": None, "reason": str(error)}


def acquire(lots, position, quantity, basis):
    require(quantity > 0, "FIFO acquisition must have positive quantity")
    lots.append({"source": position, "raw": quantity, "basis": basis})


def consume(lots, quantity):
    require(quantity > 0, "FIFO disposal must have positive quantity")
    known, unknown, allocations = Fraction(), 0, []
    while quantity and lots:
        lot = lots[0]
        used = min(quantity, lot["raw"])
        value = None if lot["basis"] is None else lot["basis"] * used / lot["raw"]
        allocations.append({"source": lot["source"], "raw": str(used),
                            "basis_usdc_raw_exact": None if value is None else str(value)})
        if value is None:
            unknown += used
        else:
            lot["basis"] -= value
            known += value
        lot["raw"] -= used
        quantity -= used
        if not lot["raw"]:
            lots.pop(0)
    return known, unknown, quantity, allocations


def display_shares_raw(raw, multiplier_wad):
    require(raw >= 0 and multiplier_wad > 0, "Invalid balance or multiplier")
    return raw * multiplier_wad // 10**18


def advance_checkpoint(state, delta):
    """Reference transition for locally validated deltas. The caller supplies verified coverage."""
    previous = state["checkpoint"]
    delta_digest = sha256(json.dumps(delta, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    if state.get("last_delta_digest") == delta_digest:
        return state
    require(delta["coverage_complete"] and delta["from"] == previous["through"] + 1
            and delta["through"] >= delta["from"] and delta["previous_hash"] == previous["hash"]
            and delta["catalog_sha256"] == state["catalog_sha256"], "Delta coverage or starting anchor mismatch")
    count, observation = delta["new_transactions"], delta["last_observed"]
    require(count >= 0 and ((count == 0 and observation is None) or
            (count > 0 and observation is not None and delta["from"] <= observation["block"] <= delta["through"])),
            "Observation position does not match the delta")
    return {**state, "checkpoint": {"through": delta["through"], "hash": delta["hash"]},
            "last_delta_digest": delta_digest, "revision": state["revision"] + 1,
            "last_observed": dict(observation) if count else state["last_observed"]}
