import assert from "node:assert/strict";
import { test } from "node:test";
import { getAddress, zeroAddress, type Address, type Hash } from "viem";
import type { TransferObservation } from "../lib/discovery/model";
import { aggregateParticipants, auditCounts, baseAddressError, classifyCode, isRepeat, isWalletCandidate, parseBaseAddress, type WalletAuditRow } from "../lib/wallets/model";

const wallet = "0x03a76cd88814c9fcf57d12d7c1c0e2969e613e31";
const other = "0x0000000000000000000000000000000000000011";
const hash = (n: string): Hash => `0x${n.repeat(64)}`;
const tx: TransferObservation = { from: wallet, to: other, asset: "AAPLc", hash: hash("1"), block: 41, index: 1 };

test("accepts exact nonzero Base addresses and rejects partial, malformed, or repeated inputs", () => {
  assert.equal(parseBaseAddress(wallet), getAddress(wallet));
  assert.equal(parseBaseAddress(getAddress(wallet)), getAddress(wallet));
  for (const input of [zeroAddress, "0x123", "agent.eth", `${wallet}\n`, [wallet], wallet.replace("03a7", "03A7")]) {
    assert.equal(parseBaseAddress(input), null);
  }
});

test("wallet input explains invalid addresses and accepts a complete pasted address with outer whitespace", () => {
  assert.equal(baseAddressError(`  ${getAddress(wallet)}  `), null);
  assert.match(baseAddressError("")!, /Enter a Base wallet address/);
  assert.match(baseAddressError("agent.eth")!, /Start the address with 0x/);
  assert.match(baseAddressError("0x1")!, /incomplete/);
  assert.match(baseAddressError("0xZ")!, /Use only/);
  assert.match(baseAddressError(wallet + "0")!, /too long/);
  assert.match(baseAddressError(zeroAddress)!, /zero address/);
  assert.match(baseAddressError(wallet.replace("03a7", "03A7"))!, /checksum/);
});

test("deduplicates transactions per participant and treats repeat as distinct hashes across periods", () => {
  const data = aggregateParticipants([
    [tx, tx, { ...tx, index: 2, to: zeroAddress }, { ...tx, asset: "NVDAc", hash: hash("2"), block: 42 }],
    [{ ...tx, hash: hash("3"), block: 91, from: getAddress(wallet), to: wallet }],
  ]);
  assert.equal(data.rows.length, 2);
  assert.equal(data.transactionHashes, 3);
  const row = data.rows.find(row => row.address.toLowerCase() === wallet)!;
  assert.equal(row.transactions, 3);
  assert.equal(row.periods, 2);
  assert.deepEqual(row.assets, ["AAPLc", "NVDAc"]);
  assert.deepEqual(row.examples.map(example => example.block), [91, 42]);
  assert.equal(isRepeat(row), true);
  assert.equal(isRepeat({ transactions: 300, periods: 1 }), false);
  assert.equal(isRepeat({ transactions: 2, periods: 2 }), false);
});

test("requires affirmative sender or delegation proof and leaves generic contracts unresolved", () => {
  assert.equal(classifyCode("0x", true, 100).kind, "ordinary");
  const noCode = classifyCode(undefined, false, 100);
  const deployed = classifyCode("0x60016001", true, 100);
  assert.equal(noCode.kind, "no-code");
  assert.equal(deployed.kind, "contract");
  assert.equal(isWalletCandidate(noCode), false);
  assert.equal(isWalletCandidate(deployed), false);
  const designation = `0xef0100${"11".repeat(20)}` as const;
  assert.equal(classifyCode(designation, false, 100).kind, "delegated");
  assert.equal(classifyCode(`${designation}00`, false, 100).kind, "contract");
  assert.equal(isWalletCandidate({ kind: "router", basis: "official" }), false);
  assert.equal(isWalletCandidate({ kind: "smart-account", basis: "EntryPoint event" }), true);
});

test("distinguishes receipt-confirmed observations from independently verified trades", () => {
  const row: WalletAuditRow = { wallet: wallet as Address, hash: hash("1"), block: 100, query: "ok", transfer: [
    { asset: "AAPLc", confirmed: true, amount: "123", index: 1, classification: "unclassified", reason: "Unsupported router" },
  ] };
  const unavailable: WalletAuditRow = { ...row, hash: hash("2"), query: "unavailable", transfer: [] };
  const verified: WalletAuditRow = { ...row, hash: hash("3"), transfer: [{ ...row.transfer[0], classification: "buy" }] };
  assert.deepEqual(auditCounts([row, row, unavailable, verified]), { sampled: 3, confirmed: 2, verified: 1 });
});
