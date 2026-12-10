import "server-only";

import { createPrivateKey, createPublicKey, randomBytes, sign } from "node:crypto";
import { readBoundedJson } from "../http/bounded-json";
import { isRecord } from "../identity/profile";
import { parseBaseAddress } from "../wallets/model";
import { hashPattern, network, type Facilitator, type FacilitatorRequest } from "./protocol";
import type { Hex } from "viem";

const host = "api.cdp.coinbase.com";
const prefix = "/platform/v2/x402/";
const definitiveRejections = new Set(["insufficient_funds", "invalid_exact_evm_payload_signature",
  "invalid_exact_evm_payload_authorization_valid_before", "invalid_exact_evm_payload_authorization_valid_after",
  "invalid_exact_evm_payload_authorization_value_mismatch", "invalid_exact_evm_payload_authorization_recipient_mismatch"]);

export function createCdpFacilitator(keyId: string, secret: string, transport: typeof fetch = fetch): Facilitator {
  const bytes = Buffer.from(secret, "base64");
  if (!keyId || keyId.length > 256 || bytes.length !== 64 || bytes.toString("base64") !== secret) {
    throw new Error("Configure a CDP Ed25519 API key for live payments.");
  }
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), bytes.subarray(0, 32)]),
    type: "pkcs8", format: "der" });
  const pub = createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32);
  if (!pub.equals(bytes.subarray(32))) throw new Error("Invalid CDP Ed25519 key.");
  const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

  async function post(operation: "verify" | "settle", request: FacilitatorRequest) {
    const path = prefix + operation;
    const now = Math.floor(Date.now() / 1000);
    const head = base64url({ alg: "EdDSA", typ: "JWT", kid: keyId, nonce: randomBytes(16).toString("hex") });
    const claims = base64url({ sub: keyId, iss: "cdp", iat: now, nbf: now, exp: now + 120, uris: [`POST ${host}${path}`] });
    const token = `${head}.${claims}.${sign(null, Buffer.from(`${head}.${claims}`), key).toString("base64url")}`;
    try {
      const response = await transport(`https://${host}${path}`, {
        method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(operation === "verify" ? 3500 : 12_000),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(request),
      });
      // CDP also documents HTTP 500 with settlement_pending and a known transaction.
      if (!response.ok && response.status !== 400 && !(operation === "settle" && response.status === 500)) throw new Error();
      const result: unknown = await readBoundedJson(response, 16 * 1024);
      if (!isRecord(result)) throw new Error();
      return { value: result, ok: response.ok, status: response.status };
    } catch { throw new Error("Facilitator unavailable."); }
  }

  return {
    async verify(request) {
      const { value: result, ok } = await post("verify", request);
      if (result.isValid === false && typeof result.invalidReason === "string" && result.invalidReason !== "unexpected_verify_error") return false;
      if (ok && result.isValid === true && result.invalidReason === undefined && parseBaseAddress(result.payer) === request.paymentPayload.payload.authorization.from) return true;
      throw new Error("Invalid facilitator verification response.");
    },
    async settle(request) {
      const { value: result, ok, status } = await post("settle", request);
      const isPending = result.success === false && result.errorReason === "settlement_pending";
      const validContext = result.network === network &&
        (isPending && result.payer === undefined || parseBaseAddress(result.payer) === request.paymentPayload.payload.authorization.from) &&
        (result.amount === undefined || result.amount === request.paymentRequirements.amount);
      if (validContext && (ok && result.success === true && result.errorReason === undefined || isPending) &&
          typeof result.transaction === "string" && hashPattern.test(result.transaction) && !/^0x0{64}$/i.test(result.transaction)) {
        return { status: "submitted", transaction: result.transaction.toLowerCase() as Hex };
      }
      if (status !== 500 && validContext && result.success === false && result.transaction === "" &&
          typeof result.errorReason === "string" && definitiveRejections.has(result.errorReason)) return { status: "rejected" };
      throw new Error("Settlement outcome is uncertain.");
    },
  };
}
