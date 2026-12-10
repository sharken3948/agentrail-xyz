"""Build the server snapshot from the verified local Base B20 exports."""
import argparse
import csv
from datetime import datetime
from decimal import Decimal
from hashlib import sha256
from io import StringIO
import json
from pathlib import Path
import re
from tempfile import NamedTemporaryFile


ROOT = Path(__file__).resolve().parents[1]
ZERO = "0x" + "0" * 40


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_json(path):
    return json.loads(path.read_bytes())


def checked_csv(path, metadata):
    content = path.read_bytes()
    require(len(content) == metadata["bytes"] and sha256(content).hexdigest() == metadata["sha256"],
            f"Checksum or size mismatch: {path}")
    return csv.DictReader(StringIO(content.decode()))


def micro_usdc(value):
    scaled = Decimal(value) * 1_000_000
    require(scaled.is_finite() and scaled == scaled.to_integral_value(), f"Invalid USDC amount: {value}")
    return int(scaled)


def epoch(value):
    return int(datetime.fromisoformat(value).timestamp())


def aggregate_transfers(path, metadata, participants, first, last):
    digest = sha256()
    with path.open("rb", buffering=4 * 1024 * 1024) as file:
        require(path.stat().st_size == metadata["bytes"], "Transfer export size mismatch")

        def lines():
            for line in file:
                digest.update(line)
                yield line.decode()

        reader = csv.reader(lines())
        require(next(reader) == [
            "chain_id", "block_number", "transaction_hash", "log_index", "token_contract",
            "symbol", "from_address", "to_address", "raw_amount", "decimals", "block_timestamp",
        ], "Unexpected transfer export schema")
        count = 0
        timestamp_block = None
        for chain, raw_block, _, _, _, _, sender, receiver, _, _, utc in reader:
            count += 1
            if raw_block != timestamp_block:
                block = int(raw_block)
                require(chain == "8453" and first <= block <= last and
                        (timestamp_block is None or block > int(timestamp_block)), "Unexpected transfer chain or block")
                timestamp = epoch(utc)
                timestamp_block = raw_block
            for wallet in (sender,) if sender == receiver else (sender, receiver):
                if wallet == ZERO:
                    continue
                activity = participants[wallet]
                activity[0] += 1
                activity[1] = block
                activity[2] = timestamp
        require(count == metadata["rows"] and digest.hexdigest() == metadata["sha256"],
                "Transfer export count or checksum mismatch")


def build(data, expansion):
    b20 = data / "b20"
    bindings = data / "agent-b20"
    coverage = read_json(b20 / "coverage_manifest.json")
    identity = read_json(bindings / "summary_manifest.json")
    performance = read_json(expansion / "summary_manifest.json")
    first, last = coverage["blocks"]
    require(coverage["state"] == "complete" and coverage["chain_id"] == identity["history_scope"]["chain_id"] ==
            performance["chain_id"] == 8453 and coverage["complete_ranges"] == [[first, last]] and
            identity["history_scope"]["b20_blocks"] == [first, last], "Incompatible snapshot coverage")
    participants = {}
    for row in checked_csv(b20 / "b20_unique_wallets.csv", coverage["exports"]["participants"]):
        wallet = row["address"]
        require(re.fullmatch(r"0x[0-9a-f]{40}", wallet) and wallet != ZERO and wallet not in participants,
                f"Invalid or duplicate participant: {wallet}")
        participants[wallet] = [0, 0, 0]
    require(len(participants) == coverage["unique_nonzero_participants"] == coverage["exports"]["participants"]["rows"],
            "Participant count mismatch")
    statuses = {}
    for row in checked_csv(bindings / "participant_classification.csv", identity["files"]["participant_classification.csv"]):
        wallet, status = row["wallet"], row["status"]
        require(wallet not in statuses and status in ("VERIFIED", "CANDIDATE_UNVERIFIED", "DISCOVERY_UNRESOLVED"),
                f"Invalid participant status: {wallet}")
        statuses[wallet] = status
    require(statuses.keys() == participants.keys(), "Identity and participant address sets differ")

    associations = {}
    verified_positions = set()
    for row in checked_csv(bindings / "historically_verified_bindings.csv", identity["files"]["historically_verified_bindings.csv"]):
        wallet, agent, tx = row["wallet"], row["agent_id"], row["transaction_hash"]
        require(row["status"] == "VERIFIED" and statuses[wallet] == "VERIFIED" and re.fullmatch(r"[1-9][0-9]*", agent),
                f"Invalid binding: {wallet}")
        position = [int(row["block"]), tx, int(row["transaction_index"]), int(row["log_index"])]
        verified_positions.add((wallet, position[0], tx))
        # Keep one exact historical proof position per wallet/agent pair.
        associations.setdefault(wallet, {}).setdefault(agent, position)
    context = {(row["wallet"], row["agent_id"]) for row in
               checked_csv(expansion / "wallet_agent_context.csv", performance["files"]["wallet_agent_context.csv"])}
    require(context == {(wallet, agent) for wallet, agents in associations.items() for agent in agents} and
            len(context) == identity["metrics"]["verified_wallet_agent_pairs"], "Wallet/agent evidence mismatch")

    trades = {}
    for row in checked_csv(expansion / "verified_trades.csv", performance["files"]["verified_trades.csv"]):
        tx, wallet, block = row["transaction_hash"], row["wallet"], int(row["block"])
        side = {"CONFIRMED_BUY": "BUY", "CONFIRMED_SELL": "SELL"}[row["classification"]]
        amount = int(row["settled_usdc_raw"])
        basis = row["basis_status"] == "VERIFIED_FIFO_REALIZED_BEFORE_NETWORK_FEES"
        # A wallet/transaction can contribute only once regardless of associated agent IDs.
        trade = {"hash": tx, "block": block, "side": side, "symbol": row["symbol"],
                 "asset": row["asset"], "usdc": amount, "verifiedBasis": basis}
        require((wallet, block, tx) in verified_positions and amount > 0, f"Trade lacks binding or settlement: {tx}")
        unique = trades.setdefault(wallet, {})
        require(tx not in unique or unique[tx] == trade, f"Conflicting duplicate trade: {tx}")
        unique[tx] = trade

    profiles = {}
    for row in checked_csv(expansion / "wallet_performance.csv", performance["files"]["wallet_performance.csv"]):
        wallet = row["wallet"]
        require(wallet not in profiles, f"Duplicate wallet performance: {wallet}")
        rows = list(trades.get(wallet, {}).values())
        buys = [trade for trade in rows if trade["side"] == "BUY"]
        sells = [trade for trade in rows if trade["side"] == "SELL"]
        volume = sum(trade["usdc"] for trade in rows)
        priced = int(row["full_fifo_basis_sales"])
        pnl = row["verified_realized_fifo_usdc_before_network_fees"]
        require(len(buys) == int(row["buys"]) and len(sells) == int(row["sells"]) and
                volume == micro_usdc(row["confirmed_usdc_volume"]) and
                bool(pnl) == bool(priced) and priced == sum(trade["verifiedBasis"] for trade in sells) and
                row["wallet_wide_pnl_status"] == "INCOMPLETE_SCOPE", f"Performance totals or scope mismatch: {wallet}")
        profiles[wallet] = {
            "agents": [{"id": agent, "block": proof[0], "hash": proof[1], "transactionIndex": proof[2], "logIndex": proof[3]}
                       for agent, proof in sorted(associations[wallet].items(), key=lambda item: int(item[0]))],
            "buys": len(buys), "sells": len(sells), "volume": volume,
            "realized": micro_usdc(pnl) if pnl else None, "pricedSales": priced,
            "pnlStatus": row["pnl_status"], "block": int(row["last_analyzed_block"]),
            "time": epoch(row["last_analyzed_utc"]), "analyzedTransactions": int(row["analyzed_transactions"]),
            "trades": sorted(rows, key=lambda trade: (trade["block"], trade["hash"]), reverse=True),
        }
    require(profiles.keys() == associations.keys() == {wallet for wallet, status in statuses.items() if status == "VERIFIED"},
            "Verified wallet sets differ")
    counts = performance["all_transaction_classification"]
    require(sum(row["buys"] for row in profiles.values()) == counts["CONFIRMED_BUY"] and
            sum(row["sells"] for row in profiles.values()) == counts["CONFIRMED_SELL"] and
            sum(row["volume"] for row in profiles.values()) == micro_usdc(performance["confirmed_gross_usdc_volume"]),
            "Snapshot accounting differs from the performance manifest")
    aggregate_transfers(b20 / "b20_transfers.csv", coverage["exports"]["transfers"], participants, first, last)
    require(all(activity[0] for activity in participants.values()), "Participant without transfer activity")
    return {
        "from": first, "to": last, "participants": participants, "profiles": profiles,
        "candidates": sorted(wallet for wallet, status in statuses.items() if status == "CANDIDATE_UNVERIFIED"),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=ROOT / ".agentrail/data")
    parser.add_argument("--expansion", type=Path)
    parser.add_argument("--output", type=Path, default=ROOT / "data/b20-wallet-performance.json")
    args = parser.parse_args()
    expansion = args.expansion or args.data / "trading-performance/expansion-2026-11-28"
    result = build(args.data, expansion)
    with NamedTemporaryFile("w", dir=args.output.parent, delete=False) as file:
        json.dump(result, file, separators=(",", ":"), sort_keys=True)
        file.write("\n")
    Path(file.name).replace(args.output)
    print(f"{len(result['participants']):,} participants, {len(result['profiles'])} verified profiles")


if __name__ == "__main__":
    main()
