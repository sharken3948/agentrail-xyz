import "server-only";

import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createWalletClient, decodeFunctionData, erc20Abi, http, isAddressEqual, keccak256, parseAbi, parseTransaction,
  publicActions, serializeTransaction, size, zeroAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { settlement } from "@/lib/b20/venues";
import { createBaseRpc } from "@/lib/base/rpc";
import { accountAbi, accountImplementation, type TradingAccount } from "./account-model";
import { baseForkUrl, forkPolicyAbi, pilotDuration, pilotPerOrder, pilotTurnover } from "./fork-authorization";
import { CopyCheckError } from "./checks";

import { deployedCopyPolicy } from "@/lib/b20/copy-release";

const runtimeHash = deployedCopyPolicy.runtimeHash;
const feeOracle = "0x420000000000000000000000000000000000000F";
const feeAbi = parseAbi([
  "function getL1FeeUpperBound(uint256) view returns(uint256)",
  "function getOperatorFee(uint256) view returns(uint256)",
]);
export const signingForkChain = 31337;

export function readPilotExecutor(owner: Address) {
  const path = join(homedir(), ".config", "agentrail", "copy-pilot-executor.key");
  let key: string;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > 68) {
        throw new Error();
      }
      key = readFileSync(fd, "utf8").trim();
    } finally { closeSync(fd); }
  } catch { throw new Error("The dedicated executor needs an owner-only key file."); }
  if (!/^0x[0-9a-f]{64}$/i.test(key)) throw new Error("The dedicated executor key is invalid.");
  let account;
  try { account = privateKeyToAccount(key as Hex); }
  catch { throw new Error("The dedicated executor key is invalid."); }
  if (isAddressEqual(account.address, owner)) throw new Error("The executor must be separate from the primary wallet.");
  return account;
}

export async function verifyPolicy(rpc: Pick<ReturnType<typeof createBaseRpc>, "getChainId" | "getCode">, policy: Address) {
  const [chain, code] = await Promise.all([rpc.getChainId(), rpc.getCode({ address: policy })]);
  if (chain !== 8453 || !code || keccak256(code) !== runtimeHash) throw new Error("The verified Base pilot policy is unavailable.");
}

export function verifyPilotGrant(grant: readonly [Address, bigint, bigint, bigint, bigint, bigint],
  executor: Address, timestamp: bigint) {
  if (isAddressEqual(grant[0], zeroAddress)) throw new CopyCheckError("grant-missing");
  if (!isAddressEqual(grant[0], executor)) throw new CopyCheckError("grant-executor");
  if (grant[1] <= timestamp) throw new CopyCheckError("grant-expired");
  if (grant[1] > timestamp + pilotDuration || grant[2] > pilotPerOrder || grant[3] > pilotTurnover) {
    throw new CopyCheckError("grant-limits");
  }
  if (grant[4] >= grant[3]) throw new CopyCheckError("grant-spent");
}

export function policySender(executor: ReturnType<typeof readPilotExecutor>, policy: Address, wallet: Address, fork = false,
  maxBufferedFee?: bigint, assertRunning?: (grantVersion: bigint) => Promise<void>) {
  const chain = fork ? { ...base, id: signingForkChain } : base;
  const transport = http(fork ? baseForkUrl : "https://mainnet.base.org", {
    retryCount: 0, timeout: 8_000, fetchOptions: { redirect: "error" },
  });
  const client = createWalletClient({ account: executor, chain, transport }).extend(publicActions);
  return async (from: Address, to: Address, data: Hex, assertFresh: () => void) => {
    if (!isAddressEqual(from, executor.address) || !isAddressEqual(to, policy)) throw new CopyCheckError("signer-scope");
    const decoded = decodeFunctionData({ abi: forkPolicyAbi, data });
    if (decoded.functionName !== "trade" || !isAddressEqual(decoded.args[0], wallet) ||
        decoded.args[1].usdc > pilotPerOrder || !isAddressEqual(decoded.args[1].token, deployedCopyPolicy.token.address)) throw new CopyCheckError("signer-scope");
    const [id, code] = await Promise.all([
      client.getChainId(),
      client.getCode({ address: policy }),
    ]);
    if (id !== chain.id || !code || keccak256(code) !== runtimeHash) throw new CopyCheckError("signer-chain");
    const request = await client.prepareTransactionRequest({ chain, to, data, value: BigInt(0), type: "eip1559" });
    if (maxBufferedFee !== undefined) {
      if (request.gas === undefined || request.maxFeePerGas === undefined) throw new CopyCheckError("fee-estimate");
      const unsignedSize = BigInt(size(serializeTransaction({ ...request, chainId: chain.id })));
      const { number: blockNumber } = await client.getBlock();
      const [l1, operator, balance] = await Promise.all([
        client.readContract({ address: feeOracle, abi: feeAbi, functionName: "getL1FeeUpperBound", args: [unsignedSize], blockNumber }),
        client.readContract({ address: feeOracle, abi: feeAbi, functionName: "getOperatorFee", args: [request.gas], blockNumber }),
        client.getBalance({ address: executor.address, blockNumber }),
      ]);
      const bufferedFee = request.gas * request.maxFeePerGas + l1 + operator;
      if (bufferedFee > maxBufferedFee || bufferedFee > balance) throw new CopyCheckError("fee-budget");
    }
    if (assertRunning) await assertRunning(decoded.args[1].grantVersion);
    assertFresh();
    const serializedTransaction = await executor.signTransaction(request);
    const signed = parseTransaction(serializedTransaction);
    if (!("chainId" in signed) || signed.chainId !== chain.id) throw new CopyCheckError("signer-chain");
    return {
      hash: keccak256(serializedTransaction),
      broadcast: async () => {
        if (assertRunning) await assertRunning(decoded.args[1].grantVersion);
        assertFresh();
        return client.sendRawTransaction({ serializedTransaction });
      },
    };
  };
}

export async function pilotBalance(rpc: ReturnType<typeof createBaseRpc>, account: TradingAccount,
  policy: Address, executor: Address, token: Address) {
  const block = await rpc.getBlock();
  if (!block.hash) throw new Error("Could not verify current pilot wallet state.");
  const at = { blockHash: block.hash, requireCanonical: true } as const;
  const owner = (address: Address) => rpc.readContract({
    address: account.address, abi: accountAbi, functionName: "isOwnerAddress", args: [address], ...at,
  });
  const balance = (address: Address) => rpc.readContract({
    address, abi: erc20Abi, functionName: "balanceOf", args: [account.address], ...at,
  });
  const [count, primary, module, relay, grant, cash, holding] = await Promise.all([
    rpc.readContract({ address: account.address, abi: accountAbi, functionName: "ownerCount", ...at }),
    owner(account.owner), owner(policy), owner(executor),
    rpc.readContract({ address: policy, abi: forkPolicyAbi, functionName: "grants", args: [account.address], ...at }),
    balance(settlement.address), balance(token),
  ]);
  const implementation = await rpc.getStorageAt({ address: account.address,
    slot: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc", ...at });
  verifyPilotGrant(grant, executor, block.timestamp);
  if (!implementation || !isAddressEqual("0x" + implementation.slice(-40) as Address, accountImplementation)) {
    throw new CopyCheckError("wallet-implementation");
  }
  if (!primary) throw new CopyCheckError("wallet-owner");
  if (count !== BigInt(2) || !module || relay) throw new CopyCheckError("wallet-policy-owners");
  return { state: "verified-policy", cash, holding };
}
