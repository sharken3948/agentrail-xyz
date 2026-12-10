import {
  BaseError, ContractFunctionRevertedError, getAddress, maxUint256, parseAbi, zeroAddress,
  type Address, type PublicClient,
} from "viem";
import { base } from "../market";

export const identityRegistry = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";

export const identityRegistryAbi = parseAbi([
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function getAgentWallet(uint256 agentId) view returns (address)",
  "function tokenURI(uint256 tokenId) view returns (string)",
  "error ERC721NonexistentToken(uint256 tokenId)",
]);

type Field<T> =
  | { status: "present"; value: T }
  | { status: "unset" }
  | { status: "unavailable" };

type Identity = {
  id: string;
  block: string;
};

export type IdentityResult =
  | { status: "invalid" }
  | { status: "unavailable"; id: string }
  | ({ status: "missing" } & Identity)
  | ({
      status: "found";
      owner: Address;
      wallet: Field<Address>;
      uri: Field<string>;
    } & Identity);

export function parseAgentId(input: unknown): bigint | null {
  if (typeof input !== "string" || input.length > 78 || !/^[0-9]+$/.test(input) || input !== input.trim()) return null;
  const id = BigInt(input);
  return id <= maxUint256 ? id : null;
}

function isNonexistentToken(error: unknown, agentId: bigint) {
  if (!(error instanceof BaseError)) return false;
  const reverted = error.walk(cause => cause instanceof ContractFunctionRevertedError);
  return reverted instanceof ContractFunctionRevertedError &&
    reverted.data?.errorName === "ERC721NonexistentToken" &&
    reverted.data.args?.[0] === agentId;
}

export async function queryIdentity(
  input: unknown,
  client: Pick<PublicClient, "getChainId" | "getBlockNumber" | "readContract">,
): Promise<IdentityResult> {
  const agentId = parseAgentId(input);
  if (agentId === null) return { status: "invalid" };
  const id = agentId.toString();

  try {
    if (await client.getChainId() !== base.chainId) return { status: "unavailable", id };

    const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
    const block = blockNumber.toString();
    const call = { address: identityRegistry, abi: identityRegistryAbi, args: [agentId], blockNumber } as const;

    let owner: Address;
    try {
      owner = getAddress(await client.readContract({ ...call, functionName: "ownerOf" }));
    } catch (error) {
      if (isNonexistentToken(error, agentId)) return { status: "missing", id, block };
      throw error;
    }
    if (owner === zeroAddress) return { status: "unavailable", id };

    const [wallet, uri] = await Promise.allSettled([
      client.readContract({ ...call, functionName: "getAgentWallet" }).then(value => getAddress(value)),
      client.readContract({ ...call, functionName: "tokenURI" }),
    ]);

    return {
      status: "found",
      id,
      block,
      owner,
      wallet: wallet.status === "rejected" ? { status: "unavailable" } :
        wallet.value === zeroAddress ? { status: "unset" } : { status: "present", value: wallet.value },
      uri: uri.status === "rejected" ? { status: "unavailable" } :
        !uri.value.trim() ? { status: "unset" } : { status: "present", value: uri.value },
    };
  } catch {
    return { status: "unavailable", id };
  }
}
