import { consumeProofApi } from "../../scripts/consume-proof-api.mjs";

// The child uses HTTP-shaped messages over IPC so this works in a socket-restricted test runner.
const origin = "http://proof-consumer.invalid";
globalThis.fetch = async (url, init) => {
  const reply = new Promise(resolve => process.once("message", resolve));
  process.send({ path: new URL(url).pathname, method: init.method ?? "GET", headers: init.headers, body: init.body });
  const { status, headers, body } = await reply;
  return new Response(body, { status, headers });
};
try {
  process.send({ result: await consumeProofApi(origin, JSON.parse(process.argv[2])) });
} catch (error) {
  process.send({ error: error.stack });
  process.exitCode = 1;
} finally {
  process.disconnect();
}
