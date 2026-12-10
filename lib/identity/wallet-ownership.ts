import "server-only";

import { createHash, randomBytes } from "node:crypto";
import { createSiweMessage } from "viem/siwe";
import type { Address, Hex } from "viem";
import { parseBaseAddress } from "../wallets/model";
import {
  agentProfilePath, isRecord, parseAgentClaim, profileChainId,
  type AgentClaimInput, type OwnershipEvidence, type StoredProfile,
} from "./profile";
import type { ProfileStore, VersionedProfileStore } from "./profile-store";
import { createAdmission } from "../storage/admission";
import { createMemoryStore, type AtomicStore } from "../storage/atomic";
import { configuredOrigin, type BetaFeatures } from "../storage/deployment";
import { observe } from "../storage/metrics";

const localOrigins = ["http://localhost:3000", "http://127.0.0.1:3000"];
const lifetimeMs = 300_000;
const maxBodyBytes = 8_192;
const maxIssuesPerMinute = 40;
const maxVerifications = 4;
const tokenPattern = /^[0-9a-f]{64}$/;
const signaturePattern = /^0x(?:[0-9a-fA-F]{2}){1,1024}$/;

export function trustedProfileOrigin(host: string | null, configured = configuredOrigin()): string | null {
  if (!host) return null;
  if (!configured) return localOrigins.find(origin => new URL(origin).host === host) ?? null;
  try {
    const url = new URL(configured);
    const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    return url.origin === configured && url.host === host &&
      (url.protocol === "https:" || url.protocol === "http:" && loopback) ? url.origin : null;
  } catch {
    return null;
  }
}

type Challenge = {
  wallet: Address; origin: string; message: string; claim: AgentClaimInput | null;
  issuedAt: number; expiresAt: number; revision: string | null;
};
const localRevision = (profile: StoredProfile | null) =>
  profile === null ? null : createHash("sha256").update(JSON.stringify(profile)).digest("hex");

export type VerifyOwnership = (wallet: Address, message: string, signature: Hex) => Promise<OwnershipEvidence | null>;

function response(status: number, body: object) {
  return Response.json(body, { status, headers: {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(status === 429 ? { "Retry-After": "5" } : {}),
  } });
}

function error(status: number, code: string) {
  return response(status, { error: { code } });
}

async function readBody(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return null;
  const length = request.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > maxBodyBytes)) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, 3_000);
  const buffer = new Uint8Array(maxBodyBytes);
  let used = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (used + chunk.value.length > buffer.length) {
        void reader.cancel().catch(() => {});
        return null;
      }
      buffer.set(chunk.value, used);
      used += chunk.value.length;
    }
    if (timedOut) return null;
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used)));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

export function createWalletOwnershipHandler({ store, verify, now = Date.now, configuredOrigin, backend = createMemoryStore(now), publish = true }: {
  store: ProfileStore | VersionedProfileStore; verify: VerifyOwnership; now?: () => number; configuredOrigin?: string; backend?: AtomicStore;
  publish?: boolean;
}) {
  const parse = createAdmission(backend, "wallet-parse", { requestsPerMinute: 160, concurrency: 8, leaseMs: 8_000 });
  const issue = createAdmission(backend, "wallet-issue", { requestsPerMinute: maxIssuesPerMinute, concurrency: 8, leaseMs: 15_000 });
  const verifySlot = createAdmission(backend, "wallet-verify", { requestsPerMinute: 80, concurrency: maxVerifications, leaseMs: 20_000 });
  const keyFor = (token: string) => "challenge:" + createHash("sha256").update(token).digest("hex");

  return observe("wallet.ownership", async (record, request: Request, access?: BetaFeatures) => {
    const canPublish = publish && (access?.identityPublication ?? true);
    const origin = trustedProfileOrigin(request.headers.get("host"), configuredOrigin);
    if (!origin || request.headers.get("origin") !== origin) return error(403, "ORIGIN_NOT_ALLOWED");
    const release = async (done: () => Promise<void>) => {
      try { await done(); } catch { record("storage-release-failed"); }
    };
    try {
      const parsing = await parse();
      if (!parsing.release) return error(429, "BUSY");
      let body;
      try { body = await readBody(request); } finally { await release(parsing.release); }
      if (!body) return error(400, "INVALID_REQUEST");

      if (body.action === "challenge") {
        if (!canPublish && body.claim !== undefined) {
          return publish ? error(403, "PILOT_ACCESS_REQUIRED") : error(503, "BETA_FEATURE_DISABLED");
        }
        const wallet = parseBaseAddress(body.wallet);
        const claim = body.claim === undefined ? null : parseAgentClaim(body.claim);
        if (!wallet || body.chainId !== profileChainId || Object.keys(body).some(key => !["action", "wallet", "chainId", "claim"].includes(key)) ||
            body.claim !== undefined && !claim) return error(400, "INVALID_REQUEST");
        const slot = await issue();
        if (!slot.release) return error(429, "BUSY");
        try {
          const token = randomBytes(32).toString("hex");
          const key = keyFor(token);
          const revision = "snapshot" in store ? (await store.snapshot(origin, wallet)).revision :
            localRevision(await store.read(origin, wallet));
          const { time } = await backend.read(key);
          const expiresAt = time + lifetimeMs;
          const url = new URL(origin);
          const uri = new URL(agentProfilePath, url);
          uri.searchParams.set("wallet", wallet);
          const message = createSiweMessage({
            scheme: url.protocol.slice(0, -1), domain: url.host, address: wallet, chainId: profileChainId,
            nonce: randomBytes(16).toString("hex"), version: "1", uri: uri.toString(),
            issuedAt: new Date(time), expirationTime: new Date(expiresAt),
            statement: claim ? "Verify wallet control and publish the selected public Agentrail profile claim." : "Verify wallet control for Agentrail.",
            requestId: claim ? "publish-agent-claim" : "verify-wallet-control",
            ...(claim ? { resources: ["urn:agentrail:claim:" + createHash("sha256").update(JSON.stringify(claim)).digest("hex")] } : {}),
          });
          const challenge: Challenge = { origin, wallet, claim, message, issuedAt: time, expiresAt, revision };
          if (!await backend.swap(key, null, JSON.stringify(challenge), lifetimeMs, expiresAt)) {
            return error(503, "VERIFICATION_UNAVAILABLE");
          }
          return response(200, { token, message });
        } finally {
          await release(slot.release);
        }
      }

      if (body.action !== "verify" || Object.keys(body).some(key => !["action", "token", "signature"].includes(key)) ||
          typeof body.token !== "string" || !tokenPattern.test(body.token) ||
          typeof body.signature !== "string" || !signaturePattern.test(body.signature)) return error(400, "INVALID_REQUEST");
      const challengeKey = keyFor(body.token);
      const { value, time } = await backend.read(challengeKey);
      if (!value) return error(409, "CHALLENGE_UNAVAILABLE");
      const challenge = JSON.parse(value) as Challenge;
      if (challenge.origin !== origin || time < challenge.issuedAt || time >= challenge.expiresAt) {
        return error(409, "CHALLENGE_UNAVAILABLE");
      }
      if (!canPublish && challenge.claim !== null) {
        return publish ? error(403, "PILOT_ACCESS_REQUIRED") : error(503, "BETA_FEATURE_DISABLED");
      }
      const slot = await verifySlot(createHash("sha256").update(JSON.stringify([origin, challenge.wallet])).digest("hex"));
      if (!slot.release) return error(429, "BUSY");
      try {
        if (!await backend.swap(challengeKey, value, null, undefined, challenge.expiresAt)) {
          return error(409, "CHALLENGE_UNAVAILABLE");
        }
        let proof;
        try { proof = await verify(challenge.wallet, challenge.message, body.signature as Hex); }
        catch {
          record("upstream-unavailable");
          return error(503, "VERIFICATION_UNAVAILABLE");
        }
        const { time: checkedAt } = await backend.read(challengeKey);
        if (checkedAt < challenge.issuedAt || checkedAt >= challenge.expiresAt) return error(409, "CHALLENGE_UNAVAILABLE");
        if (!proof) return error(401, "SIGNATURE_INVALID");
        const previous = await store.read(origin, challenge.wallet);
        const verifiedAt = new Date(checkedAt).toISOString();
        if (previous && previous.ownership.verifiedAt > new Date(challenge.issuedAt).toISOString()) {
          return error(409, "CHALLENGE_UNAVAILABLE");
        }
        const profile: StoredProfile = {
          version: 1, chainId: profileChainId, wallet: challenge.wallet, origin,
          ownership: { ...proof, verifiedAt },
          claim: challenge.claim ? { ...challenge.claim, claimedAt: verifiedAt } : previous?.claim ?? null,
        };
        if ("compareAndWrite" in store) {
          if (!await store.compareAndWrite(profile, challenge.revision, challenge.expiresAt)) {
            return error(409, "CHALLENGE_UNAVAILABLE");
          }
        } else {
          if (localRevision(previous) !== challenge.revision) return error(409, "CHALLENGE_UNAVAILABLE");
          await store.write(profile);
        }
        return response(200, { wallet: profile.wallet, ownership: profile.ownership, claim: canPublish ? profile.claim : null });
      } finally {
        await release(slot.release);
      }
    } catch {
      record("storage-unavailable");
      return error(503, "VERIFICATION_UNAVAILABLE");
    }
  });
}
