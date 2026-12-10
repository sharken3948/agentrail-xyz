"""Bounded registry reads for large wallet-only refresh units."""
from collections import deque
import re

from wallet_baseline_analysis import REGISTRY, require
from wallet_refresh_jobs import JobLimit

MAX_UNIT_BLOCKS = 90_000
REGISTRY_CHUNK = 45_000
MAX_REGISTRY_QUERIES = 90
RANGE_LIMIT = re.compile(
    r"block range|range (?:is )?too (?:large|wide)|(?:log|result) limit|"
    r"(?:maximum|max|limited to) [\d,]+ blocks|query returned more than|response size exceeded",
    re.I,
)


def paired_finalized(live):
    heads = []
    for provider in ("alchemy", "publicnode"):
        chain, _ = live.batch(provider, [("chain", "eth_chainId", []),
                                         ("job-finalized", "eth_getBlockByNumber", ["finalized", False])], fresh=True)
        require(chain["result"] == "0x2105", "Unexpected chain ID")
        heads.append(live.header(provider, "job-finalized", "finalized"))
    return min(heads, key=lambda header: header["block"])


def read_registry(live, provider, lo, hi, ids, *, topics,
                  max_blocks=MAX_UNIT_BLOCKS, max_queries=MAX_REGISTRY_QUERIES):
    """Exhaust disjoint registry ranges and fail closed on transport or coverage errors."""
    require(1 <= hi - lo + 1 <= max_blocks, "Registry interval outside bounds")
    # Each element records one filter and its exact inclusive block range.
    pending = deque((key, label, filter_topics, start, min(start + REGISTRY_CHUNK - 1, hi))
                    for start in range(lo, hi + 1, REGISTRY_CHUNK)
                    for key, label, filter_topics in topics(ids))
    output = {"complete": True, "wallet_events": [], "nft_transfers": [], "upgrades": [], "rpc_ids": []}
    covered = []
    spent = 0
    while pending:
        batch = [pending.popleft() for _ in range(min(9, len(pending)))]
        spent += len(batch)
        if spent > max_queries:
            raise JobLimit("Registry subquery limit reached")
        calls = [(label, "eth_getLogs", [{"address": REGISTRY, "topics": filter_topics,
                                         "fromBlock": hex(start), "toBlock": hex(end)}])
                 for _, label, filter_topics, start, end in batch]
        rows = live.batch(provider, calls, optional=True)
        for (key, label, filter_topics, start, end), row in zip(batch, rows, strict=True):
            error = row["error"]
            if error:
                message = str(error.get("message", ""))
                if error["code"] == "JOB_LIMIT":
                    raise JobLimit("Registry response budget exhausted")
                if error["code"] == "HTTP_429" or not RANGE_LIMIT.search(message):
                    raise ValueError(f"{label}: {error['code']} {message[:240]}")
                if start == end:
                    raise JobLimit("Registry query exceeds capacity at one block")
                middle = (start + end) // 2
                pending.append((key, label, filter_topics, start, middle))
                pending.append((key, label, filter_topics, middle + 1, end))
                continue
            require(isinstance(row["result"], list), "Invalid registry response")
            for event in row["result"]:
                require(start <= int(event["blockNumber"], 16) <= end, "Registry result outside its subrange")
            output[key].extend(row["result"])
            output["rpc_ids"].append(row["id"])
            covered.append({"filter": key, "from_block": start, "through_block": end, "rpc_id": row["id"]})
    for key, _, _ in topics(ids):
        high = lo - 1
        for item in sorted((item for item in covered if item["filter"] == key), key=lambda item: item["from_block"]):
            require(item["from_block"] == high + 1, "Registry coverage is not contiguous")
            high = item["through_block"]
        require(high == hi, "Registry subranges did not reach the pinned target")
    output["ranges"] = covered
    return output
