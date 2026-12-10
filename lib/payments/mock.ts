import "server-only";

import { digest, type Authorization, type Facilitator } from "./protocol";
import type { Address, Hex } from "viem";

// Only the mock facilitator recognizes this marker. It cannot authorize EIP-3009.
export function mockSignature(auth: Authorization): Hex {
  const marker = digest(JSON.stringify([auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce]));
  return `0x${marker}${marker}ff`;
}

export function mockTransaction(from: Address, to: Address, nonce: Hex): Hex {
  return `0x${digest(JSON.stringify(["agentrail-mock", from, to, nonce]))}`;
}

export function createMockFacilitator(): Facilitator {
  return {
    async verify({ paymentPayload: { payload } }) { return payload.signature === mockSignature(payload.authorization); },
    async settle({ paymentPayload: { payload } }) {
      if (payload.signature !== mockSignature(payload.authorization)) return { status: "rejected" };
      const { from, to, nonce } = payload.authorization;
      return { status: "submitted", transaction: mockTransaction(from, to, nonce) };
    },
  };
}
