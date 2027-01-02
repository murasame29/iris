import assert from "node:assert/strict";
import { test } from "node:test";
import { host, localApp, type LiveService } from "./http.ts";

const base = "http://" + host;
const launch = "ab".repeat(32);
const origin = { host, origin: base };
const bearer = { ...origin, authorization: "Bearer " + launch };
const repo = { id: 7, name: "example/project", branch: "main", sha: "a".repeat(40), files: ["docs/readme.md"] };
const request = { repoId: repo.id, baseSha: repo.sha, path: repo.files[0], harness: "ollama", instruction: "見出しを変更" };

function setup() {
  const calls: unknown[] = [];
  const service: LiveService = {
    config: { mode: "github", repositories: [repo], models: ["ollama", "kiro-cli"] },
    list() { calls.push("list"); return []; },
    async start(input) {
      calls.push(input);
      if (input.baseSha !== repo.sha || input.repoId !== repo.id || !repo.files.includes(input.path)
          || !service.config.models.includes(input.harness)) return;
      return "run-1";
    },
    async cancel(id) { calls.push(id); return true; },
    async approve(...args) { calls.push(args); return false; },
  };
  const app = localApp(service, "Iris", launch);
  const exchange = (headers: Record<string, string> = bearer) =>
    app.request(base + "/api/session", { method: "POST", headers });
  const cookie = async () => (await exchange()).headers.get("set-cookie")!.split(";")[0];
  const post = (cookie: string, data: unknown, headers = {}, path = "/runs") =>
    app.request(base + "/api" + path, {
      method: "POST", headers: { ...origin, cookie, "content-type": "application/json", ...headers },
      body: JSON.stringify(data),
    });
  return { app, service, calls, exchange, cookie, post };
}

test("live mode exchanges a valid launch bearer exactly once, never on a page load or via query/body", async () => {
  const { service, app, exchange } = setup();
  for (const key of [undefined, "", launch.slice(1), launch.toUpperCase(), launch + "0"]) {
    assert.throws(() => localApp(service, "Iris", key), /session configuration/);
  }
  assert.throws(() => localApp({
    list: () => [], start: async () => undefined, approve: async () => false, cancel: async () => false,
  }, "Iris", launch), /session configuration/);
  const page = await app.request(base + "/#" + launch, { headers: { host } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.has("set-cookie"), false);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.equal(await page.text(), "Iris");
  const viaBody = await app.request(base + "/api/session?key=" + launch, {
    method: "POST", headers: origin, body: JSON.stringify({ key: launch }),
  });
  assert.equal(viaBody.status, 403);
  for (const headers of [origin, { ...bearer, host: "localhost:4317" }, { ...bearer, origin: "null" },
    { host, authorization: bearer.authorization }, { ...bearer, origin: "https://other.invalid" },
    { ...origin, authorization: "Bearer " + "0".repeat(64) }, { ...origin, authorization: launch }]) {
    const denied = await exchange(headers);
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.has("set-cookie"), false);
    assert.equal(await denied.text(), "");
  }
  const results = await Promise.all([exchange(), exchange(), exchange()]);
  assert.deepEqual(results.map(r => r.status).sort(), [204, 403, 403]);
  const cookies = results.flatMap(r => r.headers.getSetCookie());
  assert.equal(cookies.length, 1);
  assert.match(cookies[0], /^iris_local=[a-f0-9]{64};/);
  for (const attr of ["Path=/api", "HttpOnly", "SameSite=Strict"]) assert.ok(cookies[0].split("; ").includes(attr));
  assert.ok(!cookies[0].includes(launch));
  assert.equal((await exchange()).status, 403);
});

test("config, history and mutations require this instance's cookie and loopback authority", async () => {
  const { app, calls, service, cookie, post } = setup();
  const own = await cookie();
  const other = await setup().cookie();
  const unauthorized: Record<string, string>[] = [
    { host, cookie: "" }, { host, cookie: other }, { host, cookie: "iris_local=" + launch },
    { host: "example.invalid", cookie: own }, { host, origin: "https://other.invalid", cookie: own },
  ];
  for (const headers of unauthorized) {
    for (const path of ["/api/config", "/api/runs"]) {
      const denied = await app.request(base + path, { headers });
      assert.equal(denied.status, 403);
      assert.equal(await denied.text(), "");
    }
    for (const path of ["/runs", "/runs/run-1/approve", "/runs/run-1/cancel"]) {
      assert.equal((await post(own, request, headers, path)).status, 403);
    }
  }
  assert.equal((await post(own, request, { origin: "" })).status, 403);
  assert.deepEqual(calls, []);
  const headers = { host, cookie: own };
  const config = await app.request(base + "/api/config", { headers });
  assert.equal(config.status, 200);
  assert.equal(config.headers.get("cache-control"), "no-store");
  assert.deepEqual(await config.json(), service.config);
  const history = () => app.request(base + "/api/runs", { headers });
  assert.deepEqual(await (await history()).json(), []);
  service.list = async () => undefined;
  assert.equal((await history()).status, 403);
  service.list = async () => { throw Error("dummy-secret"); };
  const failed = await history();
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: "unavailable" });
});

test("live starts accept exact targets and instructions and reject fixture flags or injected settings", async () => {
  const { calls, cookie, post, service } = setup();
  const own = await cookie();
  for (const data of [null, [], { scenario: "direct", harness: "kiro-cli", instruction: "change" },
    ...[{ repoId: "7" }, { repoId: 0 }, { repoId: 1.5 }, { repoId: Number.MAX_SAFE_INTEGER + 1 },
      { baseSha: "main" }, { baseSha: repo.sha.toUpperCase() }, { path: "" }, { path: "a".repeat(241) },
      { taskId: "../run" }, { harness: "codex-acp" }, { harness: "kiro-crew" }, { instruction: " " },
      { instruction: "あ".repeat(2800) }, { instruction: "a\0b" }, { scenario: "direct" }, { scenario: "retry" },
      { sample: false }, { ownerId: "other" }, { command: "run" }, { grantIncluded: true }, { token: "dummy-secret" },
    ].map(patch => ({ ...request, ...patch }))]) {
    assert.equal((await post(own, data)).status, 400);
  }
  assert.equal((await post(own, request, { "content-type": "text/plain" })).status, 400);
  assert.equal((await post(own, { ...request, instruction: "x".repeat(17000) })).status, 413);
  assert.deepEqual(calls, []);
  const next = { ...request, harness: "kiro-cli", taskId: "task-1" };
  for (const body of [request, next]) {
    const response = await post(own, body);
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { id: "run-1" });
  }
  assert.deepEqual(calls, [{ ...request, taskId: undefined }, next]);
  service.config.models = ["ollama"];
  for (const data of [next, { ...request, path: "other.md" }, { ...request, repoId: 8 },
    { ...request, baseSha: "b".repeat(40) }]) {
    assert.equal((await post(own, data)).status, 409);
  }
});
