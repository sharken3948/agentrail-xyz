import assert from "node:assert/strict";
import test from "node:test";
import { getAddress } from "viem";
import data from "../data/b20-wallet-performance.json";
import { createWalletSnapshot } from "../lib/performance/snapshot";

const wallet = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const otherWallet = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const candidate = "0xcccccccccccccccccccccccccccccccccccccccc";
const unresolved = "0xdddddddddddddddddddddddddddddddddddddddd";
const absent = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const hash = (digit: string) => `0x${digit.repeat(64)}`;
const time = 1_800_000_000;

function record() {
  return {
    agents: [17, 19].map(id => ({ id: String(id), block: 100, hash: hash("a"), transactionIndex: 0, logIndex: 1 })),
    buys: 0, sells: 1, volume: 1_840_050, realized: null, pricedSales: 0,
    pnlStatus: "TRADE_SETTLEMENT_ONLY",
    block: 100, time, analyzedTransactions: 1,
    trades: [{ hash: hash("a"), block: 100, side: "SELL", asset: otherWallet, symbol: "TEST", usdc: 1_840_050, verifiedBasis: false }],
  };
}

function fixture() {
  const first = record();
  const second = {
    ...record(),
    agents: first.agents.slice(0, 1),
    buys: 2, sells: 0, volume: 1_100_000, analyzedTransactions: 2,
    trades: [
      { ...first.trades[0], side: "BUY", hash: hash("b"), usdc: 550_000 },
      { ...first.trades[0], side: "BUY", hash: hash("c"), usdc: 550_000 },
    ],
  };
  return {
    from: 100, to: 101,
    participants: { [wallet]: [15, 101, time + 2], [otherWallet]: [3, 101, time + 2], [candidate]: [2, 100, time], [unresolved]: [1, 100, time] },
    candidates: [candidate],
    profiles: { [wallet]: first, [otherWallet]: second },
  };
}

test("counts each wallet transaction once and retains multiple and shared agent IDs", () => {
  const snapshot = createWalletSnapshot(fixture());
  const ranked = snapshot.leaderboard("volume");
  assert.deepEqual(ranked.map(row => row.performance.agents.map(agent => agent.id)), [["17", "19"], ["17"]]);
  assert.equal(ranked.length, 2);
  assert.equal(ranked.reduce((sum, row) => sum + row.performance.volume, 0), 2_940_050);
  const invalid = fixture();
  invalid.profiles[wallet].trades.push({ ...invalid.profiles[wallet].trades[0] });
  assert.throws(() => createWalletSnapshot(invalid), /Malformed B20 performance/);
});

test("reports missing FIFO basis independently of a verified sale and retains measurable zero PnL", () => {
  const source = fixture();
  const lookup = createWalletSnapshot(source).lookup(wallet);
  assert.equal(lookup?.performance?.sells, 1);
  assert.equal(lookup?.performance?.pricedSales, 0);
  assert.equal(lookup?.performance?.realized, null);
  const changed = {
    ...source.profiles[wallet], pnlStatus: "VERIFIED_FIFO_SUBSET_BEFORE_NETWORK_FEES",
    pricedSales: 1, realized: 0, trades: [{ ...source.profiles[wallet].trades[0], verifiedBasis: true }],
  };
  const profile = createWalletSnapshot({ ...source, profiles: { ...source.profiles, [wallet]: changed } }).lookup(wallet);
  assert.equal(profile?.performance?.realized, 0);
  assert.equal(profile?.performance?.pricedSales, 1);
});

test("finds profiles by normalized address and keeps candidate and unresolved discovery distinct", () => {
  const snapshot = createWalletSnapshot(fixture());
  assert.equal(snapshot.lookup(` ${getAddress(wallet)} `)?.wallet, wallet);
  assert.equal(snapshot.lookup(candidate)?.status, "CANDIDATE_UNVERIFIED");
  assert.equal(snapshot.lookup(unresolved)?.status, "DISCOVERY_UNRESOLVED");
  assert.equal(snapshot.lookup(unresolved)?.performance, null);
  assert.equal(snapshot.lookup(unresolved)?.activity[0], 1);
  assert.equal(snapshot.lookup(absent), null);
  for (const input of ["bad", "", "0x" + "0".repeat(40), [wallet], null]) assert.equal(snapshot.lookup(input), null);
});

test("sorts by exact settled volume or confirmed trade count", () => {
  const snapshot = createWalletSnapshot(fixture());
  assert.deepEqual(snapshot.leaderboard("volume").map(row => row.wallet), [wallet, otherWallet]);
  assert.deepEqual(snapshot.leaderboard("trades").map(row => row.wallet), [otherWallet, wallet]);
  assert.deepEqual(snapshot.leaderboard("volume").map(row => row.wallet), [wallet, otherWallet]);
});

test("rejects missing records and malformed or inconsistent evidence at snapshot load", () => {
  const source = fixture();
  assert.throws(() => createWalletSnapshot(null), /Invalid B20 wallet snapshot/);
  assert.throws(() => createWalletSnapshot({ ...source, participants: { ...source.participants, [wallet]: [0] } }), /Malformed B20 participant/);
  assert.throws(() => createWalletSnapshot({ ...source, profiles: { ...source.profiles, [wallet]: { ...source.profiles[wallet], volume: 1 } } }), /Malformed B20 performance/);
  assert.throws(() => createWalletSnapshot({ ...source, profiles: { ...source.profiles, [absent]: record() } }), /has no participant/);
});

test("the shipped snapshot reproduces verified wallet-level totals and the Panda positive control", () => {
  const snapshot = createWalletSnapshot(data);
  const rows = snapshot.leaderboard("volume");
  assert.equal(snapshot.size, 22_697);
  assert.equal(rows.length, 14);
  assert.equal(Object.keys(data.profiles).length, 87);
  assert.equal(new Set(Object.values(data.profiles).flatMap(profile => profile.agents.map(agent => agent.id))).size, 136);
  assert.equal(rows.reduce((sum, row) => sum + row.performance.buys, 0), 47);
  assert.equal(rows.reduce((sum, row) => sum + row.performance.sells, 0), 35);
  assert.equal(rows.reduce((sum, row) => sum + row.performance.volume, 0), 9_781_178_762);
  assert.equal(rows.filter(row => row.performance.realized !== null).length, 7);
  assert.equal(rows.reduce((sum, row) => sum + row.performance.pricedSales, 0), 16);
  const panda = snapshot.lookup("0x3e1fe6c4e81b9f59912b0b9074e71dd2f1a61919");
  assert.ok(panda?.status === "VERIFIED");
  assert.ok(panda.performance.agents.some(agent => agent.id === "98568"));
  assert.ok(panda.performance.trades.some(trade => trade.usdc === 20_369_498 && trade.side === "SELL" && !trade.verifiedBasis));
});
