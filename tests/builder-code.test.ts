import test from "node:test";
import assert from "node:assert/strict";
import { Attribution } from "ox/erc8021";
import { decodeFunctionData, encodeFunctionData, numberToHex, type Address, type Hex } from "viem";
import { builderCode, sameCallIgnoringAttribution, withBuilderSuffix, withoutBuilderSuffix } from "../lib/copy-trading/builder-code";
import { accountAbi, buildAccountRequest, buildPolicyRequest, factoryAbi, fundingAbi, grantAbi, matchesOwnerRequest, walletBatchAbi } from "../lib/copy-trading/account-model";
import { forkPolicyAbi } from "../lib/copy-trading/fork-authorization";
import { deployedCopyPolicy } from "../lib/b20/copy-release";

const code = "bc_r9jm3mne";
const owner: Address = "0x0000000000000000000000000000000000001234";
const address: Address = "0x0000000000000000000000000000000000004321";
const account = { owner, address };
const transfer = encodeFunctionData({ abi: fundingAbi, functionName: "transfer", args: [address, BigInt(5000)] });

async function withCode<T>(value: string | undefined, run: () => T | Promise<T>) {
  const previous = process.env.AGENTRAIL_BUILDER_CODE;
  if (value === undefined) delete process.env.AGENTRAIL_BUILDER_CODE; else process.env.AGENTRAIL_BUILDER_CODE = value;
  try { return await run(); } finally {
    if (previous === undefined) delete process.env.AGENTRAIL_BUILDER_CODE; else process.env.AGENTRAIL_BUILDER_CODE = previous;
  }
}

test("the builder suffix is appended once, ends with the ERC-8021 marker and decodes to the code", () => {
  const suffixed = withBuilderSuffix(transfer, code);
  assert.ok(suffixed.startsWith(transfer));
  // codes (11 bytes) + length (1) + schema id (1) + marker (16)
  assert.equal((suffixed.length - transfer.length) / 2, 11 + 1 + 1 + 16);
  assert.equal(suffixed.slice(-32), "80218021802180218021802180218021");
  assert.deepEqual(Attribution.fromData(suffixed), { codes: [code], id: 0 });
  assert.equal(withBuilderSuffix(suffixed, code), suffixed);
  assert.equal(withBuilderSuffix(suffixed, "other"), suffixed);
  assert.equal(withoutBuilderSuffix(suffixed), transfer);
  assert.equal(withoutBuilderSuffix(transfer), transfer);
});

test("no suffix when AGENTRAIL_BUILDER_CODE is unset, empty or malformed", async () => {
  for (const value of [undefined, "", "   ", "a,b", "bad code", "x".repeat(65)]) {
    await withCode(value, () => {
      assert.equal(builderCode(), null);
      assert.equal(withBuilderSuffix(transfer), transfer);
      assert.equal(buildAccountRequest(account, "fund", BigInt(5000)).data, transfer);
    });
  }
  await withCode(` ${code} `, () => assert.equal(builderCode(), code));
});

test("owner requests carry the suffix server-side and still decode as the same wallet calls", async () => {
  await withCode(code, () => {
    const setup = buildAccountRequest(account, "setup");
    const fund = buildAccountRequest(account, "fund", BigInt(5000));
    const withdraw = buildAccountRequest(account, "withdraw", BigInt(1000));
    const revoke = buildAccountRequest(account, "revoke", BigInt(1), numberToHex(1, { size: 32 }));
    const revokeGrant = buildPolicyRequest(account);
    const grant = buildPolicyRequest(account, { perOrderRaw: "10000", totalRaw: "20000", expiry: 2_000_000_000, install: true, feeRaw: "40000" });
    for (const request of [setup, fund, withdraw, revoke, revokeGrant, grant]) {
      assert.deepEqual(Attribution.fromData(request.data), { codes: [code], id: 0 }, request.action);
    }
    assert.equal(decodeFunctionData({ abi: factoryAbi, data: setup.data }).functionName, "createAccount");
    assert.deepEqual(decodeFunctionData({ abi: fundingAbi, data: fund.data }).args, [address, BigInt(5000)]);
    const execute = decodeFunctionData({ abi: accountAbi, data: withdraw.data });
    assert.equal(execute.functionName, "execute");
    assert.equal(decodeFunctionData({ abi: accountAbi, data: revoke.data }).functionName, "removeOwnerAtIndex");
    const revoked = decodeFunctionData({ abi: accountAbi, data: revokeGrant.data });
    assert.equal(decodeFunctionData({ abi: grantAbi, data: revoked.args[2] as Hex }).functionName, "revoke");
    // Only the outer call carries the suffix; inner Smart Wallet calls stay exact.
    assert.equal(Attribution.fromData(revoked.args[2] as Hex), undefined);
    const batch = decodeFunctionData({ abi: walletBatchAbi, data: grant.data });
    assert.equal(batch.functionName, "executeBatch");
    assert.equal(batch.args[0].length, 3);
  });
});

test("the browser review accepts a server request that differs only by the attribution suffix", async () => {
  // The browser has no AGENTRAIL_BUILDER_CODE, so it rebuilds the request without a suffix.
  const expected = await withCode(undefined, () => buildAccountRequest(account, "fund", BigInt(5000)));
  const served = await withCode(code, () => buildAccountRequest(account, "fund", BigInt(5000)));
  assert.notEqual(served.data, expected.data);
  assert.ok(matchesOwnerRequest(expected, served));
  // Any other difference is still rejected.
  const other = await withCode(code, () => buildAccountRequest(account, "fund", BigInt(5001)));
  assert.ok(!matchesOwnerRequest(expected, other));
  assert.ok(!matchesOwnerRequest(expected, { ...served, data: (expected.data + "00") as Hex }));
  assert.ok(!sameCallIgnoringAttribution(expected.data, (expected.data + "80218021802180218021802180218021") as Hex));
});

test("the executor trade calldata still decodes for the signer scope check with a suffix", () => {
  const args = [address, { token: deployedCopyPolicy.token.address, sell: false, usdc: BigInt(10000), tokenLimit: BigInt(7000),
    deadline: BigInt(2_000_000_000), sourceHash: numberToHex(7, { size: 32 }), sourceLogIndex: 4, grantVersion: BigInt(6) }] as const;
  const plain = encodeFunctionData({ abi: forkPolicyAbi, functionName: "trade", args });
  const suffixed = withBuilderSuffix(plain, code);
  const decoded = decodeFunctionData({ abi: forkPolicyAbi, data: suffixed });
  assert.equal(decoded.functionName, "trade");
  assert.deepEqual(decoded.args, decodeFunctionData({ abi: forkPolicyAbi, data: plain }).args);
});
