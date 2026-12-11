import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describeRouteError } from "../lib/copy-trading/route-errors";

test("account 503 log lines keep the class and a short message without URLs, addresses or long hex", () => {
  class HttpRequestError extends Error {}
  const leaky = new HttpRequestError("HTTP request failed. URL: https://base.example/v2/abc123secret Request body: " +
    "{\"to\":\"0x1111111111111111111111111111111111111111\",\"data\":\"0x70a082310000000000000000000000002222222222222222222222222222222222222222\"} " +
    "postgres://user:pass@db.example:5432/x " + "x".repeat(400));
  const line = describeRouteError(leaky);
  assert.equal(line.error, "HttpRequestError");
  assert(line.message.length <= 200);
  assert.doesNotMatch(line.message, /https?:|postgres:|abc123secret|0x1111111111|2222222222|user:pass/i);
  assert.match(line.message, /^HTTP request failed\. URL: \[url\]/);
  // viem errors: the short message is preferred over the long one with request details.
  const viemLike = Object.assign(new Error("long details with https://rpc.example/key"), { shortMessage: "The request took too long to respond." });
  assert.deepEqual(describeRouteError(viemLike), { error: "Error", message: "The request took too long to respond." });
  assert.deepEqual(describeRouteError("plain"), { error: "string", message: "plain" });
  // The account route logs only on GET, right where it returns the 503, and the response is unchanged.
  const route = readFileSync(new URL("../app/api/v1/copy/[resource]/route.ts", import.meta.url), "utf8");
  assert.match(route, /if \(request\.method === "GET"\) console\.error\("Copy account read failed", describeRouteError\(error\)\);\n\s+return fail\(503, "Base could not verify this account action\. No transaction was requested\."\);/);
});
