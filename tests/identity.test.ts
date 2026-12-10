import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createPublicClient, custom, decodeFunctionData, encodeErrorResult, encodeFunctionResult,
  maxUint256, zeroAddress, type Address, type Hex,
} from "viem";
import { base } from "viem/chains";
import { identityRegistry, identityRegistryAbi, queryIdentity } from "../lib/identity/registry";

const owner = "0x0000000000000000000000000000000000000001";
const wallet = "0x0000000000000000000000000000000000000002";
const uri = "ipfs://example/registration.json";
const block = 43_219_765;
const hexBlock = `0x${block.toString(16)}`;

function rpc(options: {
  id?: bigint;
  chain?: Hex;
  missing?: boolean;
  wallet?: Address;
  uri?: string;
  fail?: string;
  wrongRevertId?: boolean;
} = {}) {
  const calls: string[] = [];
  const client = createPublicClient({
    chain: base,
    transport: custom({
      async request({ method, params }) {
        calls.push(method);
        if (method === options.fail) throw new Error("RPC transport timed out");
        if (method === "eth_chainId") return options.chain ?? "0x2105";
        if (method === "eth_blockNumber") return hexBlock;
        assert.equal(method, "eth_call");
        const [call, atBlock] = params as [{ to: Address; data: Hex }, Hex];
        assert.equal(call.to, identityRegistry);
        assert.equal(atBlock, hexBlock);
        const { functionName, args } = decodeFunctionData({ abi: identityRegistryAbi, data: call.data });
        const id = options.id ?? BigInt(7);
        assert.equal(args[0], id);
        calls.push(functionName);
        if (functionName === options.fail) throw new Error("RPC timeout at https://provider.invalid/private-key");
        switch (functionName) {
          case "ownerOf":
            if (options.missing) {
              const data = encodeErrorResult({
                abi: identityRegistryAbi,
                errorName: "ERC721NonexistentToken",
                args: [options.wrongRevertId ? BigInt(0) : id],
              });
              throw Object.assign(new Error("execution reverted"), { code: 3, data });
            }
            return encodeFunctionResult({ abi: identityRegistryAbi, functionName, result: owner });
          case "getAgentWallet":
            return encodeFunctionResult({ abi: identityRegistryAbi, functionName, result: options.wallet ?? wallet });
          case "tokenURI":
            return encodeFunctionResult({ abi: identityRegistryAbi, functionName, result: options.uri ?? uri });
        }
      },
    }, { retryCount: 0 }),
  });
  return { client, calls };
}

test("reads owner, registered wallet, and URI at the same Base block", async () => {
  const { client } = rpc();
  assert.deepEqual(await queryIdentity("0007", client), {
    status: "found", id: "7", block: String(block), owner,
    wallet: { status: "present", value: wallet },
    uri: { status: "present", value: uri },
  });
});

test("recognizes the exact nonexistent-token revert and skips metadata calls", async () => {
  const { client, calls } = rpc({ missing: true });
  assert.deepEqual(await queryIdentity("7", client), { status: "missing", id: "7", block: String(block) });
  assert.deepEqual(calls, ["eth_chainId", "eth_blockNumber", "eth_call", "ownerOf"]);
});

test("rejects malformed, repeated, and out-of-range IDs without calling RPC", async () => {
  const { client, calls } = rpc();
  for (const input of ["", "-1", "+1", " 1", "1\n", "1.0", "1e3", "0x7", "７", ["7", "8"], 7, (maxUint256 + BigInt(1)).toString(), "9".repeat(1000)]) {
    assert.deepEqual(await queryIdentity(input, client), { status: "invalid" });
  }
  assert.deepEqual(calls, []);
});

test("preserves uint256 IDs without rounding and accepts token zero", async () => {
  for (const id of [BigInt(0), maxUint256]) {
    const result = await queryIdentity(id.toString(), rpc({ id }).client);
    assert.equal(result.status, "found");
    assert.equal(result.id, id.toString());
  }
});

test("distinguishes a zero wallet and blank URI from a failed field read", async () => {
  const unset = await queryIdentity("7", rpc({ wallet: zeroAddress, uri: "" }).client);
  assert.equal(unset.status, "found");
  assert.deepEqual(unset.wallet, { status: "unset" });
  assert.deepEqual(unset.uri, { status: "unset" });

  for (const [method, field] of [["getAgentWallet", "wallet"], ["tokenURI", "uri"]] as const) {
    const partial = await queryIdentity("7", rpc({ fail: method }).client);
    assert.equal(partial.status, "found");
    assert.deepEqual(partial[field], { status: "unavailable" });
  }
});

test("returns a sanitized unavailable result on RPC failures and rejects the wrong chain", async () => {
  for (const fail of ["eth_chainId", "eth_blockNumber", "ownerOf"]) {
    assert.deepEqual(await queryIdentity("7", rpc({ fail }).client), { status: "unavailable", id: "7" });
  }

  const { client, calls } = rpc({ chain: "0x1" });
  assert.deepEqual(await queryIdentity("7", client), { status: "unavailable", id: "7" });
  assert.deepEqual(calls, ["eth_chainId"]);
  assert.deepEqual(await queryIdentity("7", rpc({ missing: true, wrongRevertId: true }).client), { status: "unavailable", id: "7" });
});
