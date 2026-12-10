import test from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CopyRequestError, walletSessionFailed } from "../lib/copy-trading/browser-api";

test("a gateway failure cannot invalidate an Agentrail wallet session", () => {
  assert.equal(walletSessionFailed(new CopyRequestError("Gateway challenge", 401)), false);
  assert.equal(walletSessionFailed(new CopyRequestError("Rate limited", 429)), false);
  assert.equal(walletSessionFailed(new CopyRequestError("Expired", 401, "wallet-session-expired")), true);
  assert.equal(walletSessionFailed(new CopyRequestError("Wrong owner", 409, "wallet-session-mismatch")), true);
});

test("browser sessions restore by owner without renewal and logout clears the cookie", async t => {
  for (const name of ["AGENTRAIL_DEPLOYMENT", "AGENTRAIL_STORAGE"]) {
    const prior = process.env[name];
    process.env[name] = "local";
    t.after(() => { if (prior === undefined) delete process.env[name]; else process.env[name] = prior; });
  }
  const { GET, POST } = await import("@/app/api/v1/copy/[resource]/route");
  const owner = privateKeyToAccount(generatePrivateKey());
  const other = privateKeyToAccount(generatePrivateKey()).address;
  const origin = "http://127.0.0.1:3197";

  const invoke = (resource: string, options: { data?: object; cookie?: string; wallet?: string; origin?: string } = {}) => {
    const request = new Request(origin + "/api/v1/copy/" + resource, {
      method: options.data ? "POST" : "GET",
      headers: {
        host: "127.0.0.1:3197",
        ...(options.cookie && { cookie: options.cookie }),
        ...(options.wallet && { "x-agentrail-wallet": options.wallet }),
        ...(options.data && { origin: options.origin ?? origin, "content-type": "application/json" }),
      },
      ...(options.data && { body: JSON.stringify(options.data) }),
    });
    return (options.data ? POST : GET)(request, { params: Promise.resolve({ resource }) });
  };

  const challenge = await invoke("challenge", { data: { wallet: owner.address, channel: "browser" } });
  assert.equal(challenge.status, 200);
  const { nonce, message } = await challenge.json();
  const proof = { nonce, signature: await owner.signMessage({ message }), channel: "browser" };
  const login = await invoke("session", { data: proof });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("Set-Cookie")!;
  assert.match(cookie, /Path=\/api\/v1\/copy; HttpOnly; SameSite=Strict; Max-Age=3600/);
  const header = cookie.split(";")[0];
  const session = await invoke("session", { cookie: header, wallet: owner.address });
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), { wallet: owner.address });
  assert.equal(session.headers.get("Set-Cookie"), null);
  assert.equal((await invoke("session", { data: proof })).status, 401);
  const mismatch = await invoke("session", { cookie: header, wallet: other });
  assert.equal(mismatch.status, 409);
  assert.equal((await mismatch.json()).code, "wallet-session-mismatch");
  assert.equal((await invoke("logout", { cookie: header, data: {}, origin: "https://elsewhere.example" })).status, 403);
  assert.equal((await invoke("session", { cookie: header, wallet: owner.address })).status, 200);
  const logout = await invoke("logout", { cookie: header, data: {} });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("Set-Cookie")!, /HttpOnly; SameSite=Strict; Max-Age=0/);
  const expired = await invoke("session", { cookie: header, wallet: owner.address });
  assert.equal(expired.status, 401);
  assert.equal((await expired.json()).code, "wallet-session-expired");
  assert.equal((await invoke("logout", { data: {} })).status, 200);
});
