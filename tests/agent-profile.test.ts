import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hashMessage, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { parseSiweMessage } from "viem/siwe";
import { assembleAgentProfile, assessRegistry, parseAgentClaim, type StoredProfile } from "../lib/identity/profile";
import { createProfileStore, type ProfileStore } from "../lib/identity/profile-store";
import { createWalletOwnershipHandler, trustedProfileOrigin } from "../lib/identity/wallet-ownership";
import { createWalletVerifier } from "../lib/identity/verify-wallet";
import { lookupAuditedPerformance } from "../lib/performance/audit";

const wallet = privateKeyToAccount(generatePrivateKey());
const different = privateKeyToAccount(generatePrivateKey());
const origin = "http://localhost:3000";
const date = Date.parse("2026-11-19T10:00:00.000Z");
const claim = { name: "Evidence reviewer", description: "Operator-supplied description", agentId: "07" };
type Handler = ReturnType<typeof createWalletOwnershipHandler>;

function request(body: unknown, headers: Record<string, string> = {}) {
  return new Request(origin + "/api/v1/wallet-ownership", { method: "POST",
    headers: { origin, host: "localhost:3000", "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}
function memoryStore() {
  const data = new Map<string, StoredProfile>();
  const store: ProfileStore = {
    async read(scope, address) { return data.get(scope + address) ?? null; },
    async write(profile) { data.set(profile.origin + profile.wallet, profile); },
  };
  return { store, data };
}

type SignatureClient = ReturnType<Parameters<typeof createWalletVerifier>[0]>;
const missingContract: SignatureClient = {
  async getChainId() { return 8453; },
  async getBlock() { return { number: BigInt(90), hash: `0x${"f".repeat(64)}` }; },
  async getCode() { return undefined; },
  async readContract() { return assert.fail("Contract validation requires deployed code"); },
};

async function challenge(handler: Handler, input: Record<string, unknown> = {}) {
  const result = await handler(request({ action: "challenge", wallet: wallet.address, chainId: 8453, ...input }));
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.equal(result.headers.get("access-control-allow-origin"), null);
  return await result.json() as { token: string; message: string };
}
async function verifyRequest(handler: Handler, challenge: { token: string; message: string }, signer = wallet) {
  return handler(request({ action: "verify", token: challenge.token, signature: await signer.signMessage({ message: challenge.message }) }));
}
async function assertError(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.deepEqual(await response.json(), { error: { code } });
}

test("uses EIP-4361 signing fields and stores wallet control separately from the signed user claim", async () => {
  const { store, data } = memoryStore();
  const handler = createWalletOwnershipHandler({
    store, now: () => date, configuredOrigin: origin,
    verify: createWalletVerifier(() => assert.fail("valid EOA proof must stay local")),
  });
  const first = await challenge(handler, { claim });
  const parsed = parseSiweMessage(first.message);
  assert.equal(parsed.scheme, "http");
  assert.equal(parsed.domain, "localhost:3000");
  assert.equal(parsed.address, wallet.address);
  assert.equal(parsed.chainId, 8453);
  assert.equal(parsed.version, "1");
  assert.equal(parsed.uri, `${origin}/agents/profile?wallet=${wallet.address}`);
  assert.equal(parsed.requestId, "publish-agent-claim");
  assert.equal(parsed.expirationTime?.getTime(), date + 300_000);
  assert.match(parsed.nonce!, /^[a-f0-9]{32}$/);
  assert.match(parsed.resources![0], /^urn:agentrail:claim:[a-f0-9]{64}$/);
  assert.doesNotMatch(first.message, new RegExp(first.token));
  assert.equal(data.size, 0);
  const verified = await verifyRequest(handler, first);
  assert.equal(verified.status, 200);
  const body = await verified.json();
  assert.equal(body.ownership.method, "eip191");
  assert.equal(body.claim.agentId, "7");
  assert.equal(body.claim.name, claim.name);
  assert.equal(body.autonomousExecution, undefined);
  assert.equal(data.size, 1);
  const second = await challenge(handler);
  assert.notEqual(second.token, first.token);
  assert.notEqual(parseSiweMessage(second.message).nonce, parsed.nonce);
  assert.equal(parseSiweMessage(second.message).requestId, "verify-wallet-control");
  assert.equal((await verifyRequest(handler, second)).status, 200);
  assert.equal((await store.read(origin, wallet.address))?.claim?.name, claim.name);
  await assertError(await verifyRequest(handler, first), 409, "CHALLENGE_UNAVAILABLE");
});

test("rejects cross-chain, foreign or missing origin, forged host, and malformed input before verifying", async () => {
  const { store } = memoryStore();
  const handler = createWalletOwnershipHandler({ store, configuredOrigin: origin, verify: async () => assert.fail("verified invalid input") });
  const payload = { action: "challenge", chainId: 8453, wallet: wallet.address };
  const untrusted: Record<string, string>[] = [{ origin: "https://example.org" }, { origin: "" }, { host: "foreign.example" },
    { origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000" }];
  for (const headers of untrusted) {
    await assertError(await handler(request(payload, headers)), 403, "ORIGIN_NOT_ALLOWED");
  }
  for (const input of [{ chainId: 1 }, { wallet: "0x0" }, { wallet: "0x0000000000000000000000000000000000000000" },
    { claim: { ...claim, name: "a\u202eb" } }, { claim: { ...claim, agentId: "1e8" } }, { claim: { ...claim, name: "a".repeat(9000) } },
    { claim: { ...claim, proof: true } }, { message: "from client" }]) {
    await assertError(await handler(request({ ...payload, ...input })), 400, "INVALID_REQUEST");
  }
  await assertError(await handler(request(payload, { "content-type": "text/plain" })), 400, "INVALID_REQUEST");
  await assertError(await handler(request({ action: "verify", token: "0".repeat(64), signature: "0x0" })), 400, "INVALID_REQUEST");
  assert.equal(trustedProfileOrigin("localhost:4444", "http://localhost:4444"), "http://localhost:4444");
  assert.equal(trustedProfileOrigin("profile.example", "https://profile.example"), "https://profile.example");
  assert.equal(trustedProfileOrigin("profile.example", "http://profile.example"), null);
  assert.equal(trustedProfileOrigin("profile.example", "https://profile.example/path"), null);
  assert.equal(trustedProfileOrigin("localhost:3000", "file:///"), null);
  assert.equal(parseAgentClaim({ ...claim, description: "domain\u0000suffix" }), null);
});

test("rejects a stolen signature under another nonce, tampering, expiry, and a different signer", async () => {
  const { store, data } = memoryStore();
  let now = date;
  const handler = createWalletOwnershipHandler({ store, now: () => now, configuredOrigin: origin,
    verify: createWalletVerifier(() => missingContract) });
  const first = await challenge(handler);
  const second = await challenge(handler, { claim });
  await assertError(await handler(request({ action: "verify", token: second.token,
    signature: await wallet.signMessage({ message: first.message }) })), 401, "SIGNATURE_INVALID");
  await assertError(await verifyRequest(handler, second), 409, "CHALLENGE_UNAVAILABLE");
  const tampered = await challenge(handler, { claim });
  await assertError(await handler(request({ action: "verify", token: tampered.token,
    signature: await wallet.signMessage({ message: tampered.message.replace("Chain ID: 8453", "Chain ID: 1") }) })), 401, "SIGNATURE_INVALID");
  await assertError(await verifyRequest(handler, await challenge(handler), different), 401, "SIGNATURE_INVALID");
  const expired = await challenge(handler);
  now += 300_000;
  await assertError(await verifyRequest(handler, expired), 409, "CHALLENGE_UNAVAILABLE");
  assert.equal(data.size, 0);
});

test("redeems a challenge at most once under concurrent submissions and blocks stale claim updates", async () => {
  const { store, data } = memoryStore();
  let now = date;
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const verifier = createWalletVerifier(() => missingContract);
  const handler = createWalletOwnershipHandler({
    store, now: () => now, configuredOrigin: origin,
    async verify(...args) { entered(); await gate; return verifier(...args); },
  });
  const stale = await challenge(handler, { claim });
  now += 5;
  const current = await challenge(handler, { claim: { ...claim, name: "Newer profile" } });
  const signature = await wallet.signMessage({ message: current.message });
  const body = { action: "verify", token: current.token, signature };
  const first = handler(request(body));
  await started;
  try {
    await assertError(await handler(request(body)), 409, "CHALLENGE_UNAVAILABLE");
    await assertError(await verifyRequest(handler, stale), 429, "BUSY");
  } finally { release(); }
  assert.equal((await first).status, 200);
  await assertError(await verifyRequest(handler, stale), 409, "CHALLENGE_UNAVAILABLE");
  assert.equal(data.size, 1);
  assert.equal((await store.read(origin, wallet.address))?.claim?.name, "Newer profile");
});

test("limits challenge issuance and releases an expired verification without writing", async () => {
  const { store, data } = memoryStore();
  let now = date;
  const handler = createWalletOwnershipHandler({
    store, now: () => now, configuredOrigin: origin,
    async verify() { now += 300_000; return { method: "eip191", block: null }; },
  });
  const first = await challenge(handler);
  for (let count = 1; count < 40; count++) await challenge(handler);
  const limited = await handler(request({ action: "challenge", wallet: wallet.address, chainId: 8453 }));
  assert.equal(limited.headers.get("retry-after"), "5");
  await assertError(limited, 429, "BUSY");
  await assertError(await verifyRequest(handler, first), 409, "CHALLENGE_UNAVAILABLE");
  assert.equal(data.size, 0);
  assert.equal((await challenge(handler)).token.length, 64);
});

test("checks ERC-1271 magic against the exact signed message at a canonical finalized Base block", async () => {
  const contract = "0x0000000000000000000000000000000000000042";
  const blockHash = ("0x" + "e".repeat(64)) as Hex;
  const signature = "0x1234";
  const expected = { address: contract, blockHash, requireCanonical: true };
  const client: SignatureClient = {
    async getChainId() { return 8453; },
    async getBlock(params: unknown) { assert.deepEqual(params, { blockTag: "finalized" }); return { number: BigInt(77), hash: blockHash }; },
    async getCode(params: unknown) { assert.deepEqual(params, expected); return "0x01"; },
    async readContract(params) {
      assert.deepEqual({ address: params.address, blockHash: params.blockHash, requireCanonical: params.requireCanonical }, expected);
      assert.equal(params.functionName, "isValidSignature");
      assert.deepEqual(params.args, [hashMessage("test-only message"), signature]);
      return "0x1626ba7e";
    },
  };
  assert.deepEqual(await createWalletVerifier(() => client)(contract, "test-only message", signature), { method: "erc1271", block: "77" });
  assert.equal(await createWalletVerifier(() => ({ ...client, readContract: async () => "0xffffffff" }))(contract, "test-only message", signature), null);
  await assert.rejects(createWalletVerifier(() => ({ ...client, getChainId: async () => 1 }))(contract, "test-only message", signature));
});

test("fails closed after verifier or storage errors and keeps scoped records free of challenge material", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentrail-profile-"));
  try {
    const store = createProfileStore(root);
    const verifying = createWalletOwnershipHandler({ store, now: () => date, configuredOrigin: origin,
      verify: createWalletVerifier(() => missingContract) });
    const token = await challenge(verifying, { claim });
    assert.equal((await verifyRequest(verifying, token)).status, 200);
    const folder = join(root, (await readdir(root))[0]);
    assert.equal((await readdir(folder)).length, 1);
    const filename = join(folder, (await readdir(folder))[0]);
    const saved = await readFile(filename, "utf8");
    assert(!saved.includes(token.token));
    assert(!saved.includes("message") && !saved.includes("signature"));
    assert.equal((await createProfileStore(root).read(origin, wallet.address))?.version, 1);
    assert.equal(await store.read("http://127.0.0.1:3000", wallet.address), null);
    assert.equal(await store.read(origin, different.address), null);
    await writeFile(filename, '{"malformed":true}');
    await assert.rejects(store.read(origin, wallet.address));
    await assertError(await verifying(request({ action: "challenge", chainId: 8453, wallet: wallet.address })), 503, "VERIFICATION_UNAVAILABLE");
    const failed = createWalletOwnershipHandler({ store: memoryStore().store, now: () => date, configuredOrigin: origin, async verify() { throw new Error("private-RPC-test"); } });
    const issued = await challenge(failed);
    await assertError(await verifyRequest(failed, issued), 503, "VERIFICATION_UNAVAILABLE");
    await assertError(await verifyRequest(failed, issued), 409, "CHALLENGE_UNAVAILABLE");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unified indicators keep wallet control, registry association, claims, and audited activity independent", () => {
  const audited = "0x03a76CD88814C9fcF57d12D7C1c0E2969E613e31";
  const report = lookupAuditedPerformance(audited)!;
  const observed = assembleAgentProfile(audited, null, null, report);
  assert.equal(observed.ownership.status, "unverified");
  assert.equal(observed.claim, null);
  assert.equal(observed.registry.status, "not-requested");
  assert.equal(observed.autonomousExecution, "unverified");
  assert.equal(observed.activity.status, "observed");
  assert.equal(observed.activity.verifiedTrades, 2);
  assert.equal(observed.activity.grossUsdcRaw, "326746947");
  assert.equal(observed.activity.traversal, "sample");
  assert.equal(observed.activity.independentCompleteness, "unknown");
  assert.equal(JSON.parse(JSON.stringify(observed)).reputationScore, undefined);

  const registry = { status: "found", id: "7", block: "88", owner: wallet.address,
    wallet: { status: "present", value: audited }, uri: { status: "unset" } } as const;
  const attached = assembleAgentProfile(audited, null, registry, null);
  assert.equal(attached.registry.status, "matched");
  assert.equal(attached.ownership.status, "unverified");
  assert.equal(assessRegistry(different.address, registry).status, "mismatch");
  assert.equal(assessRegistry(audited, { ...registry, wallet: { status: "unset" } }).status, "wallet-unset");
  assert.equal(assessRegistry(audited, { ...registry, wallet: { status: "unavailable" } }).status, "wallet-unavailable");
  const stored: StoredProfile = { version: 1, chainId: 8453, wallet: wallet.address, origin,
    ownership: { method: "eip191", block: null, verifiedAt: new Date(date).toISOString() },
    claim: { ...claim, agentId: "7", claimedAt: new Date(date).toISOString() } };
  const saved = assembleAgentProfile(wallet.address, stored, null, report);
  assert.equal(saved.ownership.status, "verified");
  assert.equal(saved.claim?.name, claim.name);
  assert.equal(saved.activity.status, "not-requested");
  assert.equal(saved.autonomousExecution, "unverified");
  assert.equal(assembleAgentProfile(audited, stored, null, null).ownership.status, "unverified");
  assert.equal(assembleAgentProfile(audited, "unavailable", null, "unavailable").ownership.status, "unavailable");
});

test("same-clock local challenges cannot overwrite a claim that changed after issue", async () => {
  const { store } = memoryStore();
  const handler = createWalletOwnershipHandler({ store, now: () => date, configuredOrigin: origin,
    verify: createWalletVerifier(() => assert.fail("EOA check does not use RPC")),
  });
  const older = await challenge(handler, { claim });
  const newer = await challenge(handler, { claim: { ...claim, name: "Current claim" } });
  assert.equal((await verifyRequest(handler, newer)).status, 200);
  await assertError(await verifyRequest(handler, older), 409, "CHALLENGE_UNAVAILABLE");
  assert.equal((await store.read(origin, wallet.address))?.claim?.name, "Current claim");
});
