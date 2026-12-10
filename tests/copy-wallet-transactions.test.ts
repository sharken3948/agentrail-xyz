import test from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, numberToHex, type EIP1193Provider } from "viem";
import { buildAccountRequest, fundingAbi } from "../lib/copy-trading/account-model";
import { submitOwnerTransaction, walletRejected } from "../lib/copy-trading/browser-transactions";
import { settlement } from "../lib/b20/venues";

const owner = "0x0000000000000000000000000000000000001234";
const address = "0x0000000000000000000000000000000000004321";
const hash = numberToHex(7, { size: 32 });
const amount = BigInt(5_000);

function wallet(answer: () => unknown) {
  const calls: unknown[] = [];
  const provider = { async request(args: unknown) { calls.push(args); return answer(); } } as EIP1193Provider;
  return { calls, provider };
}

test("the wallet adapter sends a single direct funding transfer and a single owner-authorized withdrawal", async () => {
  for (const action of ["fund", "withdraw", "withdraw-nvdac"] as const) {
    const request = buildAccountRequest({ owner, address }, action, amount);
    const { calls, provider } = wallet(() => hash);
    assert.equal(await submitOwnerTransaction(provider, request), hash);
    assert.deepEqual(calls, [{ method: "eth_sendTransaction", params: [{
      from: owner, to: action === "fund" ? settlement.address : address, data: request.data, value: "0x0", chainId: "0x2105",
    }] }]);
    if (action === "fund") assert.deepEqual(decodeFunctionData({ abi: fundingAbi, data: request.data }), {
      functionName: "transfer", args: [address, amount],
    });
  }
});

test("the wallet adapter keeps rejection distinct and never repeats a send on transport errors", async () => {
  const request = buildAccountRequest({ owner, address }, "fund", amount);
  for (const code of [4001, "ACTION_REJECTED", -32603]) {
    const { calls, provider } = wallet(() => { throw Object.assign(new Error("Wallet request failed"), { code }); });
    await assert.rejects(submitOwnerTransaction(provider, request), error => walletRejected(error) === (code !== -32603));
    assert.equal(calls.length, 1);
  }
  const { calls, provider } = wallet(() => "0x01");
  await assert.rejects(submitOwnerTransaction(provider, request), /no valid transaction hash/);
  await assert.rejects(submitOwnerTransaction(provider, { ...request, chainId: 1 } as unknown as typeof request), /on Base/);
  assert.equal(calls.length, 1);
});
