import { test } from "node:test";
import assert from "node:assert/strict";
import { host, localApp } from "./http.ts";

const base = "http://" + host;
const valid = { scenario: "direct", harness: "kiro-crew", instruction: "加算" };

async function browser() {
  const calls: unknown[] = [];
  const app = localApp({
    list: () => [],
    async start(input) { calls.push(input); return "run-1"; },
    async cancel(id) { calls.push(id); return true; },
    async approve(...args) { calls.push(args); return false; },
  }, "Iris");
  const page = await app.request(base, { headers: { host } });
  const cookie = page.headers.get("set-cookie")!;
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Strict/i);
  const headers = { host, origin: base, cookie: cookie.split(";")[0], "content-type": "application/json" };
  const send = (body: unknown, override = {}, path = "") => app.request(base + "/api/runs" + path, {
    method: "POST", headers: { ...headers, ...override }, body: JSON.stringify(body),
  });
  return { app, headers, send, calls };
}

test("loopback demo requires the current viewer cookie, Host and local POST origin", async () => {
  const { app, headers, send, calls } = await browser();
  const other = await browser();
  for (const change of [{ host: "untrusted" }, { origin: "null" }, { origin: "" },
    { origin: "https://example.org" }, { cookie: "" }, { cookie: other.headers.cookie }]) {
    assert.equal((await send(valid, change)).status, 403);
  }
  assert.equal((await app.request(base + "/api/runs", { headers: { host } })).status, 403);
  assert.equal((await app.request(base + "/api/runs", { headers })).status, 200);
  assert.deepEqual(calls, []);
});

test("fixture API accepts only bounded instructions and server-known modes", async () => {
  const { send, calls } = await browser();
  for (const data of [[], null, 1, { ...valid, command: "x" }, { ...valid, scenario: "live" },
    { ...valid, harness: "other" }, { ...valid, instruction: " " }, { ...valid, taskId: "../a" }]) {
    assert.equal((await send(data)).status, 400);
  }
  assert.equal((await send({ ...valid, instruction: "a".repeat(17000) })).status, 413);
  assert.equal((await send(valid, { "content-type": "text/plain" })).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await send(valid)).status, 201);
  assert.equal((await send({}, {}, "/run-1/cancel")).status, 204);
  const approval = { headSha: "a".repeat(40), ciRunId: "ci-1" };
  assert.equal((await send({ ...approval, ownerId: "other" }, {}, "/run-1/approve")).status, 400);
  assert.equal((await send(approval, {}, "/run-1/approve")).status, 409);
  assert.deepEqual(calls, [{ ...valid, taskId: undefined }, "run-1", ["run-1", approval.headSha, "ci-1"]]);
});
