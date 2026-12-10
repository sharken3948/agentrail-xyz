import assert from "node:assert/strict";
import { test } from "node:test";
import { readBoundedJson } from "../lib/http/bounded-json";

test("upstream JSON readers cancel oversized or malformed decoded responses", async () => {
  assert.deepEqual(await readBoundedJson(Response.json({ valid: true }), 32), { valid: true });
  await assert.rejects(readBoundedJson(new Response("{}", { headers: { "Content-Length": "400" } }), 32));
  let canceled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(20)); },
    cancel() { canceled = true; },
  });
  await assert.rejects(readBoundedJson(new Response(body), 32));
  assert(canceled);
});
