import "server-only";

import { readBoundedJson } from "../http/bounded-json";
import { isRecord } from "../identity/profile";
import { hostedReportKey, reportGenerationControl, type BudgetedReportBackend } from "./report-backend";

const clock = `
local parts = redis.call('TIME')
local now = tonumber(parts[1]) * 1000 + math.floor(tonumber(parts[2]) / 1000)
`;

const readScript = clock + "return {now, redis.call('GET', KEYS[1])}";
const swapScript = clock + `
if tonumber(ARGV[5]) > 0 and now >= tonumber(ARGV[5]) then return 0 end
local current = redis.call('GET', KEYS[1])
if ARGV[1] == 'missing' then
  if current then return 0 end
elseif current ~= ARGV[2] then return 0 end
if ARGV[3] == 'delete' then
  redis.call('DEL', KEYS[1])
elseif tonumber(ARGV[6]) > 0 then
  redis.call('SET', KEYS[1], ARGV[4], 'PX', ARGV[6])
else
  redis.call('SET', KEYS[1], ARGV[4])
end
return 1
`;

const reportUsageKey = "hosted-reports:usage";

// Update usage first. A failed blob write may consume capacity, but cannot create uncounted bytes.
const putReportScript = `
if redis.call('GET', KEYS[3]) ~= 'open' then return 'paused' end
if redis.call('EXISTS', KEYS[1]) == 1 then return 'exists' end
local raw = redis.call('GET', KEYS[2])
if not raw then return redis.error_reply('Uninitialized report usage') end
local usage = cjson.decode(raw)
if type(usage) ~= 'table' then return redis.error_reply('Invalid report usage') end
local count, bytes = usage.count, usage.bytes
if type(count) ~= 'number' or count < 0 or count ~= math.floor(count)
  or type(bytes) ~= 'number' or bytes < 0 or bytes ~= math.floor(bytes) then
  return redis.error_reply('Invalid report usage')
end
local size = string.len(ARGV[1])
if count >= tonumber(ARGV[2]) or bytes + size > tonumber(ARGV[3]) then return 'full' end
redis.call('SET', KEYS[2], cjson.encode({count=count + 1, bytes=bytes + size}))
redis.call('SET', KEYS[1], ARGV[1])
return 'saved'
`;

// Retained for the historical shared-store transport fixtures. Hosted runtime uses PostgreSQL.
export function createRedisStore(url: string, token: string, namespace: string, transport: typeof fetch = fetch): BudgetedReportBackend {
  const endpoint = new URL(url);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.pathname !== "/" ||
      endpoint.search || endpoint.hash || !token || token !== token.trim() || !/^[a-z0-9-]{3,40}$/.test(namespace)) {
    throw new Error("Invalid legacy storage configuration.");
  }
  const physicalKey = (key: string) => `agentrail:${namespace}:v1:` +
    (key.startsWith("hosted-reports:") ? `{${namespace}-reports}:${key}` : key);
  async function command(script: string, keys: string[], ...args: string[]) {
    try {
      const response = await transport(endpoint, {
        method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(2000),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(["EVAL", script, String(keys.length), ...keys.map(physicalKey), ...args]),
      });
      const body = response.ok ? await readBoundedJson(response, 2 * 1024 * 1024) : null;
      if (!isRecord(body) || !Object.hasOwn(body, "result") || Object.hasOwn(body, "error")) throw new Error();
      return body.result;
    } catch {
      throw new Error("Shared storage unavailable.");
    }
  }

  return {
    async read(key) {
      const result = await command(readScript, [key]);
      if (!Array.isArray(result) || result.length !== 2 || !Number.isSafeInteger(result[0]) ||
          (result[1] !== null && typeof result[1] !== "string")) throw new Error("Invalid shared storage response.");
      return { time: result[0] as number, value: result[1] as string | null };
    },
    async swap(key, expected, value, ttlMs, before) {
      const result = await command(swapScript, [key], expected === null ? "missing" : "present", expected ?? "",
        value === null ? "delete" : "write", value ?? "", String(before ?? 0), String(ttlMs ?? 0));
      if (result !== 0 && result !== 1) throw new Error("Invalid shared storage response.");
      return result === 1;
    },
    async putBoundedReport(hash, value, { maxCount, maxBytes }) {
      const result = await command(putReportScript, [hostedReportKey(hash), reportUsageKey, reportGenerationControl],
        value, String(maxCount), String(maxBytes));
      if (result !== "saved" && result !== "exists" && result !== "full" && result !== "paused") {
        throw new Error("Invalid report storage response.");
      }
      return result;
    },
  };
}
