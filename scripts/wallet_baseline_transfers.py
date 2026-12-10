"""Read the pinned collector export once and retain only the 87-wallet slice."""
import csv
import hashlib


def extract_wallet_transfers(path, wallets, catalog, coverage):
    wallet_bytes = {wallet.encode() for wallet in wallets}
    digest = hashlib.sha256()
    selected = []
    metadata = coverage["exports"]["transfers"]
    with path.open("rb", buffering=4 * 1024 * 1024) as stream:
        header = next(stream)
        if header != (b"chain_id,block_number,transaction_hash,log_index,token_contract,symbol,"
                      b"from_address,to_address,raw_amount,decimals,block_timestamp\n"):
            raise ValueError("Unexpected transfer export header")
        digest.update(header)
        for count, line in enumerate(stream, 1):
            digest.update(line)
            # The collector uses an unquoted address column on both sides. Use
            # CSV parsing on selected rows so quoting in symbols remains valid.
            tail = line.rsplit(b",", 5)
            if tail[1] not in wallet_bytes and tail[2] not in wallet_bytes:
                continue
            chain, block, tx, index, token, symbol, sender, recipient, raw, decimals, timestamp = next(
                csv.reader([line.decode()])
            )
            if (chain != "8453" or catalog.get(token) != symbol
                    or not coverage["blocks"][0] <= int(block) <= coverage["blocks"][1]):
                raise ValueError("Selected transfer is outside its pinned source scope")
            selected.append({"block": int(block), "hash": tx, "index": int(index), "token": token,
                             "src": sender, "dst": recipient, "raw": int(raw), "decimals": int(decimals),
                             "timestamp": timestamp})
    if (digest.hexdigest() != metadata["sha256"] or count != metadata["rows"]
            or path.stat().st_size != metadata["bytes"]):
        raise ValueError("Transfer export checksum, byte count or row count mismatch")
    if any((a["block"], a["index"]) >= (b["block"], b["index"]) for a, b in zip(selected, selected[1:])):
        raise ValueError("Selected transfer positions are duplicated or out of order")
    return selected
