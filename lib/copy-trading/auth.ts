import "server-only";

import { createHash, randomBytes } from "node:crypto";
import { recoverMessageAddress, type Address, type Hex } from "viem";
import { type AtomicStore } from "@/lib/storage/atomic";

const challengeTtl = 5 * 60_000;
const sessionTtl = 60 * 60_000;
const challengeKey = (nonce: string) => "copy-challenge:" + nonce;
const sessionKey = (secret: string) => "copy-session:" + createHash("sha256").update(secret).digest("hex");
export const cookieName = "agentrail-copy";
const noncePattern = /^[a-f0-9]{48}$/;
const secretPattern = /^[a-f0-9]{64}$/;
type Channel = "browser" | "agent";
type Session = { wallet: Address; channel: Channel };
type Challenge = Session & { message: string; origin: string };
export function createCopyAuth(store: AtomicStore) {
  return {
    async challenge(wallet: Address, origin: string, channel: Channel) {
      const nonce = randomBytes(24).toString("hex");
      const message = [
        "Sign in to Agentrail Copy Trading", "", "Origin: " + origin, "Wallet: " + wallet,
        "Chain ID: 8453", "Access: " + channel, "Nonce: " + nonce, "",
        "This signature grants access to your strategy and account records. It cannot move funds or authorize trades.",
      ].join("\n");
      const payload: Challenge = { wallet, channel, message, origin };
      if (!await store.swap(challengeKey(nonce), null, JSON.stringify(payload), challengeTtl)) throw new Error("Challenge unavailable.");
      return { nonce, message, expiresIn: challengeTtl / 1000 };
    },
    async verify(nonce: unknown, signature: unknown, origin: string, channel: Channel) {
      if (typeof nonce !== "string" || !noncePattern.test(nonce) ||
          typeof signature !== "string" || !/^0x[a-f0-9]{130}$/i.test(signature)) return null;
      const key = challengeKey(nonce);
      const { value } = await store.read(key);
      if (!value) return null;
      const challenge = JSON.parse(value) as Challenge;
      if (challenge.channel !== channel || challenge.origin !== origin) return null;
      const recovered = await recoverMessageAddress({ message: challenge.message, signature: signature as Hex }).catch(() => null);
      if (recovered?.toLowerCase() !== challenge.wallet.toLowerCase()) return null;
      if (!await store.swap(key, value, null)) return null;
      const token = randomBytes(32).toString("hex");
      const session = { wallet: challenge.wallet, channel } satisfies Session;
      if (!await store.swap(sessionKey(token), null, JSON.stringify(session), sessionTtl)) throw new Error("Session unavailable.");
      return { token, wallet: session.wallet, expiresIn: sessionTtl / 1000 };
    },
    async read(token: string, channel: Channel) {
      if (!secretPattern.test(token)) return null;
      const { value } = await store.read(sessionKey(token));
      const session = value ? JSON.parse(value) as Session : null;
      return session?.channel === channel ? session : null;
    },
    async revoke(token: string, channel: Channel) {
      if (!secretPattern.test(token)) return;
      const key = sessionKey(token);
      const { value } = await store.read(key);
      if (value && (JSON.parse(value) as Session).channel === channel) await store.swap(key, value, null);
    },
  };
}
