import { createWalletOwnershipHandler } from "../../lib/identity/wallet-ownership";
import { createSharedProfileStore } from "../../lib/identity/profile-store";
import { createProofReportHandler } from "../../lib/proof-reports/http";
import { createSharedProofReportStore } from "../../lib/proof-reports/store";
import { createRedisStore } from "../../lib/storage/redis";

type Incoming = { type: "storage"; id: number; body: object; status: number } |
  { type: "request"; id: number; endpoint: "wallet" | "proof"; body: object; key?: string };

const origin = "https://agentrail.test";
let sequence = 0;
const replies = new Map<number, (response: Response) => void>();
const backend = createRedisStore("https://storage.invalid", "fixture", "multi-worker", async (_url, init) => {
  const id = ++sequence;
  const pending = new Promise<Response>(resolve => replies.set(id, resolve));
  process.send!({ type: "storage", id, command: JSON.parse(String(init?.body)) });
  return pending;
});
const wallet = createWalletOwnershipHandler({ backend, store: createSharedProfileStore(backend), configuredOrigin: origin,
  async verify() {
    process.send!({ type: "verified" });
    return { method: "eip191", block: null };
  },
});
const generate = createProofReportHandler({ backend, store: createSharedProofReportStore(backend), explicit: true });

process.on("message", (message: Incoming) => {
  if (message.type === "storage") {
    replies.get(message.id)?.(Response.json(message.body, { status: message.status }));
    replies.delete(message.id);
  } else {
    const handler = message.endpoint === "wallet" ? wallet : generate;
    const request = new Request(origin, {
      method: "POST", body: JSON.stringify(message.body),
      headers: { "content-type": "application/json", origin, host: "agentrail.test",
        ...(message.key ? { "Idempotency-Key": message.key } : {}) },
    });
    void handler(request).then(async response => process.send!({
      type: "response", id: message.id, body: await response.json(), status: response.status, headers: Object.fromEntries(response.headers),
    })).catch(() => process.exit(1));
  }
});
process.send!({ type: "ready" });
