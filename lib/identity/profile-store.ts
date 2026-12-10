import "server-only";

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Address } from "viem";
import type { AtomicStore } from "../storage/atomic";
import { localDataDir, pilot } from "../storage/runtime";
import { isRecord, parseAgentClaim, profileChainId, type StoredProfile } from "./profile";

export interface ProfileStore {
  read(origin: string, wallet: Address): Promise<StoredProfile | null>;
  write(profile: StoredProfile): Promise<void>;
}

const validDate = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

function matchesSchema(record: unknown, origin: string, wallet: Address): record is StoredProfile {
  if (!isRecord(record) || record.version !== 1 || record.chainId !== profileChainId || record.origin !== origin ||
      record.wallet !== wallet || !isRecord(record.ownership)) return false;
  const proof = record.ownership;
  if (!validDate(proof.verifiedAt) || !(proof.method === "eip191" && proof.block === null ||
      proof.method === "erc1271" && typeof proof.block === "string" && /^[0-9]{1,16}$/.test(proof.block))) return false;
  if (record.claim === null) return true;
  if (!isRecord(record.claim)) return false;
  const { claimedAt, ...claim } = record.claim;
  const normalized = parseAgentClaim(claim);
  return validDate(claimedAt) && !!normalized && normalized.name === claim.name &&
    normalized.description === claim.description && normalized.agentId === claim.agentId && claimedAt <= proof.verifiedAt;
}

export function createProfileStore(root: string): ProfileStore {
  function filename(origin: string, wallet: Address) {
    if (!/^0x[0-9a-f]{40}$/i.test(wallet)) throw new Error("Invalid profile key");
    return join(root, createHash("sha256").update(origin).digest("hex"), wallet.toLowerCase() + ".json");
  }
  return {
    async read(origin, wallet) {
      let raw: string;
      try {
        raw = await readFile(filename(origin, wallet), "utf8");
      } catch (error) {
        if (isRecord(error) && error.code === "ENOENT") return null;
        throw error;
      }
      const parsed: unknown = JSON.parse(raw);
      if (!matchesSchema(parsed, origin, wallet)) throw new Error("Invalid stored profile");
      return parsed;
    },
    async write(profile) {
      if (!matchesSchema(profile, profile.origin, profile.wallet)) throw new Error("Invalid profile record");
      const file = filename(profile.origin, profile.wallet);
      const temporary = file + "." + randomBytes(16).toString("hex") + ".tmp";
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      try {
        await writeFile(temporary, JSON.stringify(profile) + "\n", { flag: "wx", mode: 0o600 });
        await rename(temporary, file);
      } finally {
        await unlink(temporary).catch(() => {});
      }
    },
  };
}

export interface VersionedProfileStore extends Pick<ProfileStore, "read"> {
  snapshot(origin: string, wallet: Address): Promise<{ profile: StoredProfile | null; revision: string | null }>;
  compareAndWrite(profile: StoredProfile, revision: string | null, before: number): Promise<boolean>;
}

export function createSharedProfileStore(backend: AtomicStore): VersionedProfileStore {
  const key = (origin: string, wallet: Address) => "profile:" +
    createHash("sha256").update(JSON.stringify([origin, wallet.toLowerCase()])).digest("hex");
  async function snapshot(origin: string, wallet: Address) {
    const { value } = await backend.read(key(origin, wallet));
    if (value === null) return { profile: null, revision: null };
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed) || !matchesSchema(parsed.profile, origin, wallet)) throw new Error("Invalid stored profile");
    return { profile: parsed.profile, revision: createHash("sha256").update(value).digest("hex") };
  }
  return {
    snapshot,
    async read(origin, wallet) { return (await snapshot(origin, wallet)).profile; },
    async compareAndWrite(profile, revision, before) {
      const { origin, wallet } = profile;
      if (!matchesSchema(profile, origin, wallet)) throw new Error("Invalid profile record");
      const name = key(origin, wallet);
      const { value } = await backend.read(name);
      const existing = value === null ? null : createHash("sha256").update(value).digest("hex");
      if (existing !== revision) return false;
      return backend.swap(name, value, JSON.stringify({ version: randomBytes(16).toString("hex"), profile }), undefined, before);
    },
  };
}

export const profileStore = pilot.mode === "shared" ? createSharedProfileStore(pilot.store) :
  createProfileStore(join(localDataDir, "agent-profiles"));
