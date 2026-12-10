import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const root = process.argv[2];
assert(root && isAbsolute(root), "Pass the absolute temporary package-install directory.");
const load = createRequire(join(root, "package.json"));
const { ExactEvmScheme } = load("@x402/evm/exact/client");
const signer = privateKeyToAccount(generatePrivateKey());
const quoteNonce = "0x" + "42".repeat(32);
const expiresAt = Math.floor(Date.now() / 1000) + 100;
const requirements = {
  scheme: "exact", network: "eip155:8453", amount: "50000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 120,
  extra: { assetTransferMethod: "eip3009", paymentFlow: "authorization", name: "USD Coin", version: "2", nonce: quoteNonce, expiresAt },
};

// Offline key and signing only. This script does not construct a transport or submit a request.
const { payload: { authorization } } = await new ExactEvmScheme(signer).createPaymentPayload(2, requirements);
const result = {
  stockNonceMatchesQuote: authorization.nonce === quoteNonce,
  stockExpiryWithinQuote: Number(authorization.validBefore) <= expiresAt,
};
assert.deepEqual(result, { stockNonceMatchesQuote: false, stockExpiryWithinQuote: false });
console.log(JSON.stringify({ mode: "offline-ephemeral-signing", ...result }));
