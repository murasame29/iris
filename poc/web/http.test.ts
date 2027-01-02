import { test } from "node:test";
import assert from "node:assert/strict";
import { host, localApp } from "./http.ts";
import type { ReviewRun, Start } from "./types.ts";

const base = "http://" + host;
const valid = { scenario: "direct", harness: "kiro-crew", instruction: "加算" };

async function browser(runs: ReviewRun[] = []) {
  let reads = 0;
  const calls: unknown[] = [];
  const app = localApp({
    list() { reads++; return runs; },
    async start(input: Start) { calls.push(input); return "run-1"; },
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
  return { app, headers, send, calls, reads: () => reads };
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

test("only this local viewer may read the exact instruction history", async () => {
  const instruction = "確認してください。\nKeep this private.";
  const record: ReviewRun = {
    id: "run-2", taskId: "task-1", title: "Initial task", sample: true, instruction,
    harness: "codex-acp", scenario: "direct", startedAt: 1, state: "running", baseSha: "a".repeat(40),
    checks: [], approved: false,
  };
  const { app, headers, reads } = await browser([record]);
  const other = await browser();
  for (const unauthorized of [{ host }, other.headers, { ...headers, host: "other" },
    { ...headers, origin: "https://other.invalid" }]) {
    const response = await app.request(base + "/api/runs", { headers: unauthorized });
    assert.equal(response.status, 403);
    assert.equal(await response.text(), "");
  }
  assert.equal(reads(), 0);
  const response = await app.request(base + "/api/runs", { headers });
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), [record]);
  assert.equal(reads(), 1);
});

test("fixture API accepts only bounded instructions and server-known modes", async () => {
  const { send, calls } = await browser();
  for (const data of [[], null, 1, { ...valid, sample: true }, { ...valid, sample: false },
    { ...valid, taskId: "task-1", sample: true }, { ...valid, command: "x" }, { ...valid, scenario: "live" },
    { ...valid, harness: "ollama" }, { ...valid, harness: "other" }, { ...valid, instruction: " " }, { ...valid, taskId: "../a" }]) {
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
