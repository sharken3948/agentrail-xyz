import "server-only";

import {
  BaseError, ContractFunctionRevertedError, hashMessage, isAddressEqual, parseAbi, recoverMessageAddress,
  type Address, type Hash, type Hex,
} from "viem";
import { createBaseRpc } from "../base/rpc";
import { profileChainId } from "./profile";
import type { VerifyOwnership } from "./wallet-ownership";

const signatureAbi = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);
const magicValue = "0x1626ba7e";
type CanonicalAccount = { address: Address; blockHash: Hash; requireCanonical: true };
type SignatureClient = {
  getChainId(): Promise<number>;
  getBlock(params: { blockTag: "finalized" }): Promise<{ number: bigint | null; hash: Hash | null }>;
  getCode(params: CanonicalAccount): Promise<Hex | undefined>;
  readContract(params: CanonicalAccount & {
    abi: typeof signatureAbi; functionName: "isValidSignature"; args: readonly [Hash, Hex];
  }): Promise<Hex>;
};

export function createWalletVerifier(client: () => SignatureClient): VerifyOwnership {
  return async (wallet, message, signature) => {
    if (signature.length === 132) {
      try {
        if (isAddressEqual(wallet, await recoverMessageAddress({ message, signature }))) {
          return { method: "eip191", block: null };
        }
      } catch {
        // Contract wallets may use a different signature format.
      }
    }

    const rpc = client();
    if (await rpc.getChainId() !== profileChainId) throw new Error("Unexpected signature verification chain");
    const block = await rpc.getBlock({ blockTag: "finalized" });
    if (block.number === null || !block.hash) throw new Error("Finalized block unavailable");
    const at = { address: wallet, blockHash: block.hash, requireCanonical: true } as const;
    const code = await rpc.getCode(at);
    if (!code || code === "0x") return null;
    try {
      const result = await rpc.readContract({ ...at, abi: signatureAbi,
        functionName: "isValidSignature", args: [hashMessage(message), signature] });
      return result.toLowerCase() === magicValue ? { method: "erc1271", block: block.number.toString() } : null;
    } catch (cause) {
      if (cause instanceof BaseError && cause.walk(error => error instanceof ContractFunctionRevertedError) instanceof ContractFunctionRevertedError) {
        return null;
      }
      throw cause;
    }
  };
}

export const verifyWalletOwnership = createWalletVerifier(() => createBaseRpc(AbortSignal.timeout(6_000)));
