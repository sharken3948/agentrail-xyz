import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, type Address, type Hash, type Log } from "viem";
import { b20Assets } from "../lib/b20/assets";
import { decodeTransfer, pageSize, planWindow, scaleTransfer, scanB20, transferEvent } from "../lib/b20/evidence";

const wallet = "0x0000000000000000000000000000000000000011";
const other = "0x0000000000000000000000000000000000000022";
const asset = b20Assets.find(item => item.symbol === "AAPLc")!;
const block = BigInt(6000);
const hash = (number: number): Hash => `0x${number.toString(16).padStart(64, "0")}`;
const raw = BigInt("900719925474099301");
const one = BigInt("1000000000000000000");

function transfer(index = 0, from: Address = wallet, to: Address = other): Log {
  return {
    address: asset.address,
    blockHash: hash(100),
    blockNumber: block,
    data: encodeAbiParameters([{ type: "uint256" }], [raw]),
    logIndex: index,
    removed: false,
    topics: encodeEventTopics({ abi: [transferEvent], eventName: "Transfer", args: { from, to } }) as Log["topics"],
    transactionHash: hash(index + 1),
    transactionIndex: index,
  };
}

test("decodes exact Base allowlisted ERC-20 logs and rejects irrelevant or malformed events", () => {
  const log = transfer();
  const observation = decodeTransfer(log, wallet);
  assert.deepEqual(observation && { asset: observation.asset.symbol, from: observation.from, to: observation.to, raw: observation.raw },
    { asset: "AAPLc", from: wallet, to: other, raw });
  assert.equal(b20Assets.length, 12);
  assert.equal(decodeTransfer({ ...log, address: other }, wallet), null);
  assert.equal(decodeTransfer(log, "0x0000000000000000000000000000000000000033"), null);
  assert.equal(decodeTransfer({ ...log, data: "0x" }, wallet), null);
  assert.equal(decodeTransfer({ ...log, removed: true }, wallet), null);
  assert.equal(decodeTransfer({ ...log, topics: [log.topics[0]!] }, wallet), null);
});

test("scales using fixed-point bigint arithmetic and truncates to token precision", () => {
  assert.deepEqual(scaleTransfer(BigInt("250000000"), one * BigInt(3) / BigInt(2), 8), { multiplier: "1.5", shares: "3.75" });
  assert.deepEqual(scaleTransfer(raw, one, 8), { multiplier: "1", shares: "9007199254.74099301" });
  assert.deepEqual(scaleTransfer(BigInt(1), one / BigInt(2), 8), { multiplier: "0.5", shares: "0" });
  assert.equal(scaleTransfer(raw, BigInt(0), 8), null);
  assert.equal(scaleTransfer(raw, one, 256), null);
});

test("enforces finalized, inclusive, aligned ranges and bounded pages", () => {
  const head = BigInt(7000);
  assert.deepEqual(planWindow(head, {}), {
    from: BigInt(5001), to: head, start: BigInt(6501), end: head, offset: 0,
  });
  assert.deepEqual(planWindow(head, { from: "5999", to: "6500", end: "6000", offset: "12" }), {
    from: BigInt(5999), to: BigInt(6500), start: BigInt(5999), end: block, offset: 12,
  });
  for (const params of [
    { from: "2000", to: "7000" }, { from: "6999", to: "7001" }, { from: "6000" },
    { from: "6000", to: "6000", offset: "3" }, { from: "6000", to: "6500", end: "6001" },
    { from: ["6000"], to: "6100" }, { from: " 6000", to: "6100" },
  ]) assert.equal(planWindow(head, params), null);
});

function mockRpc(logs: Log[], options: {
  logError?: Error;
  receipt?: "fail" | "reverted" | "mismatch";
  scalingError?: boolean;
  timestampError?: boolean;
} = {}) {
  const reads = { logs: 0, receipts: 0, block: 0, scaling: 0 };
  const client = {
    async getBlock(args: { blockTag?: string; blockNumber?: bigint }) {
      if (args.blockTag === "finalized") return { number: BigInt(6500) };
      ++reads.block;
      assert.equal(args.blockNumber, block);
      return { hash: hash(100), number: block, timestamp: options.timestampError ? null : BigInt(1780000000) };
    },
    async getLogs(params: { address: Address[]; args: { from?: Address; to?: Address }; fromBlock: bigint; toBlock: bigint }) {
      ++reads.logs;
      assert(params.address.length <= 10);
      assert(params.address.every(address => b20Assets.some(asset => asset.address === address)));
      assert(params.toBlock - params.fromBlock < 500);
      assert(params.args.from === wallet || params.args.to === wallet);
      if (options.logError && params.args.to) throw options.logError;
      return params.fromBlock <= block && params.toBlock >= block ? logs.filter(log => params.address.includes(log.address)) : [];
    },
    async getTransaction() { return null; },
    async getTransactionReceipt({ hash: tx }: { hash: Hash }) {
      ++reads.receipts;
      if (options.receipt === "fail") throw new Error("provider timeout");
      return {
        from: wallet, to: other, transactionHash: tx, blockHash: hash(100), blockNumber: block,
        status: options.receipt === "reverted" ? "reverted" : "success",
        logs: options.receipt ? [] : logs.filter(log => log.transactionHash === tx),
      };
    },
    async readContract(args: { address: Address; blockHash: Hash; requireCanonical: boolean; functionName: string }) {
      ++reads.scaling;
      assert.equal(args.address, asset.address);
      assert.equal(args.blockHash, hash(100));
      assert.equal(args.requireCanonical, true);
      if (options.scalingError) throw new Error("historical state unavailable");
      return args.functionName === "multiplier" ? one : 8;
    },
  } as unknown as Parameters<typeof scanB20>[0];
  return { client, reads };
}

test("deduplicates logs and paginates newest first without shifting the requested block range", async () => {
  const logs = Array.from({ length: 15 }, (_, index) => transfer(index, wallet, wallet));
  const { client, reads } = mockRpc(logs);
  const range = { from: "5500", to: "6000" };
  const first = await scanB20(client, wallet, range);
  assert.equal(first.status, "ok");
  assert.equal(first.count, 15);
  assert.deepEqual(first.rows.map(row => row.logIndex), [14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
  assert(first.rows.every(row => row.confirmed && row.receiptStatus === "success" && row.scaled?.shares === "9007199254.74099301"));
  assert.deepEqual(reads, { logs: 4, receipts: pageSize, block: 1, scaling: 2 });
  assert.deepEqual(first.next, { end: block, offset: 12 });
  const second = await scanB20(client, wallet, { ...range, offset: "12" });
  assert.equal(second.status, "ok");
  assert.deepEqual(second.rows.map(row => row.logIndex), [2, 1, 0]);
  assert.deepEqual(second.next, { end: BigInt(5500), offset: 0 });
  const third = await scanB20(client, wallet, { ...range, end: "5500" });
  assert.equal(third.status, "ok");
  assert.deepEqual(third.rows, []);
  assert.equal(third.next, null);
});

test("rate limits and one-sided RPC failures cannot produce an apparently complete page", async () => {
  const limit = Object.assign(new Error("provider request failed"), { status: 429 });
  for (const [logError, status] of [[limit, "limited"], [new Error("transport failed"), "unavailable"]] as const) {
    const { client, reads } = mockRpc([transfer()], { logError });
    assert.deepEqual(await scanB20(client, wallet, {}), { status });
    assert.equal(reads.receipts, 0);
  }
});

test("handles receipt mismatches, reverted receipts, and unavailable historical metadata safely", async () => {
  for (const receipt of ["fail", "reverted", "mismatch"] as const) {
    const { client, reads } = mockRpc([transfer()], { receipt });
    const result = await scanB20(client, wallet, { from: "6000", to: "6000" });
    assert.equal(result.status, "ok");
    assert.equal(result.rows[0].confirmed, false);
    assert.equal(result.rows[0].receiptStatus, receipt === "fail" ? null : receipt === "mismatch" ? "success" : "reverted");
    assert.equal(result.rows[0].scaled, null);
    assert.equal(reads.scaling, 0);
  }
  const { client } = mockRpc([transfer()], { scalingError: true, timestampError: true });
  const result = await scanB20(client, wallet, { from: "6000", to: "6000" });
  assert.equal(result.status, "ok");
  assert.equal(result.rows[0].confirmed, true);
  assert.equal(result.rows[0].scaled, null);
  assert.equal(result.rows[0].timestamp, null);
});

test("an orphan block or inconsistent receipt coordinates cannot confirm a log", async () => {
  const range = { from: "6000", to: "6000" };
  const { client } = mockRpc([transfer()]);
  const orphan = await scanB20({
    ...client,
    async getBlock(input) {
      const block = await client.getBlock(input);
      return "blockNumber" in input ? { ...block, hash: hash(200) } : block;
    },
  }, wallet, range);
  assert.equal(orphan.status, "ok");
  assert.equal(orphan.rows[0].confirmed, false);
  assert.equal(orphan.rows[0].classification.kind, "unclassified");
  assert(orphan.rows[0].evidenceGaps.includes("CANONICAL_BLOCK_UNAVAILABLE"));
  const inconsistent = await scanB20({
    ...client,
    async getTransactionReceipt(input) {
      const receipt = await client.getTransactionReceipt(input);
      return { ...receipt, logs: receipt.logs.map(log => ({ ...log, transactionHash: hash(200) })) };
    },
  }, wallet, range);
  assert.equal(inconsistent.status, "ok");
  assert.equal(inconsistent.rows[0].confirmed, false);
  assert.equal(inconsistent.rows[0].classification.kind, "unclassified");
});

test("applies the log ceiling even when the caller does not provide scan options", async () => {
  const log = transfer();
  const { client, reads } = mockRpc(Array.from({ length: 1025 }, () => log));
  assert.deepEqual(await scanB20(client, wallet, { from: "6000", to: "6000" }), { status: "too-dense" });
  assert.equal(reads.receipts, 0);
});
