import "server-only";

import { ECDH } from "node:crypto";
import { HDKey, publicKeyToAddress } from "viem/accounts";
import { getAddress, type Address, type Hex } from "viem";
import { digest, quoteIdPattern } from "./protocol";

export function recipientFromPublicKey(value: string): (quoteId: string) => Address {
  if (!/^xpub[1-9A-HJ-NP-Za-km-z]{107}$/.test(value)) throw new Error("Configure a dedicated hardened-branch xpub.");
  const branch = HDKey.fromExtendedKey(value);
  if (branch.privateKey || branch.depth === 0 || branch.index < 0x80000000) {
    throw new Error("Configure a dedicated hardened-branch xpub.");
  }
  return quoteId => {
    if (!quoteIdPattern.test(quoteId)) throw new Error("Invalid quote identifier.");
    // An injective split of all 128 bits into five non-hardened BIP-32 indices.
    const bits = BigInt("0x" + quoteId);
    let child = branch;
    for (const shift of [124, 93, 62, 31, 0]) {
      const index = Number((bits >> BigInt(shift)) & BigInt(0x7fffffff));
      child = child.deriveChild(index);
      if (child.index !== index || !child.publicKey) throw new Error("Quote recipient derivation failed.");
    }
    const key = ECDH.convertKey(child.publicKey!, "secp256k1", undefined, "hex", "uncompressed");
    return publicKeyToAddress(`0x${key}` as Hex);
  };
}

export function mockRecipient(quoteId: string) {
  return getAddress("0x" + digest("agentrail-offline-simulation:" + quoteId).slice(0, 40));
}
