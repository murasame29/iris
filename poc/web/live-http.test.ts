import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { host, localApp, type LiveService } from "./http.ts";

const base = "http://" + host;
const launch = "ab".repeat(32);
const origin = { host, origin: base };
const tab = "X-Iris-Session";
const bearer = { ...origin, authorization: "Bearer " + launch };
const repo = { id: 7, name: "example/project", branch: "main", sha: "a".repeat(40), files: ["docs/readme.md"] };
const request = { repoId: repo.id, baseSha: repo.sha, path: repo.files[0], harness: "ollama", instruction: "見出しを変更" };

function setup() {
  const calls: unknown[] = [];
  const service: LiveService = {
    config: { mode: "github", repositories: [repo], models: ["ollama", "kiro-cli"] },
    async getConfig(signal) { calls.push("config"); return signal.aborted ? undefined : service.config; },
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
  const credentials = async () => {
    const { headers } = await exchange();
    return { cookie: headers.get("set-cookie")!.split(";")[0], [tab]: headers.get(tab)! };
  };
  const post = (auth: Record<string, string>, data: unknown, headers = {}, path = "/runs") =>
    app.request(base + "/api" + path, {
      method: "POST", headers: { ...origin, ...auth, "content-type": "application/json", "Idempotency-Key": randomUUID(), ...headers },
      body: JSON.stringify(data),
    });
  return { app, service, calls, exchange, credentials, post };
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
  assert.equal(page.headers.has(tab), false);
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
    assert.equal(denied.headers.has(tab), false);
    assert.equal(await denied.text(), "");
  }
  const results = await Promise.all([exchange(), exchange(), exchange()]);
  assert.deepEqual(results.map(r => r.status).sort(), [204, 403, 403]);
  const cookies = results.flatMap(r => r.headers.getSetCookie());
  assert.equal(cookies.length, 1);
  assert.match(cookies[0], /^iris_local=[a-f0-9]{64};/);
  for (const attr of ["Path=/api", "HttpOnly", "SameSite=Strict"]) assert.ok(cookies[0].split("; ").includes(attr));
  assert.ok(!cookies[0].includes(launch));
  const keys = results.flatMap(r => r.headers.get(tab) ?? []);
  assert.equal(keys.length, 1);
  assert.match(keys[0], /^[a-f0-9]{64}$/);
  assert.notEqual(keys[0], launch);
  assert.ok(!cookies[0].includes(keys[0]));
  assert.equal((await exchange()).status, 403);
});

test("all live routes require the same launch’s cookie and independent tab key on loopback", async () => {
  const { app, calls, credentials, post } = setup();
  const own = await credentials();
  const other = await setup().credentials();
  const unauthorized: Record<string, string>[] = [
    {}, { cookie: own.cookie }, { [tab]: own[tab] }, { ...own, cookie: other.cookie },
    { ...own, [tab]: other[tab] }, { ...own, [tab]: launch }, { ...own, [tab]: own[tab].slice(1) },
    { ...own, [tab]: own.cookie.split("=")[1] }, { ...own, cookie: "iris_local=" + launch },
    { ...own, host: "example.invalid" }, { ...own, origin: "https://other.invalid" },
  ];
  for (const auth of unauthorized) {
    for (const path of ["/api/config", "/api/runs"]) {
      const denied = await app.request(base + path, { headers: { host, ...auth } });
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.has(tab), false);
      assert.equal(await denied.text(), "");
    }
    for (const path of ["/runs", "/runs/run-1/approve", "/runs/run-1/cancel", "/runs/run-1/publish"]) {
      assert.equal((await post(auth, request, {}, path)).status, 403);
    }
  }
  assert.equal((await post(own, request, { origin: "" })).status, 403);
  assert.deepEqual(calls, []);
});

test("config and history recheck access, deny stale data and suppress diagnostics", async () => {
  const { app, calls, service, credentials } = setup();
  const headers = { host, ...await credentials() };
  const config = () => app.request(base + "/api/config", { headers });
  const history = () => app.request(base + "/api/runs", { headers });
  const ok = await config();
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal(ok.headers.has(tab), false);
  assert.deepEqual(await ok.json(), service.config);
  assert.deepEqual(await (await history()).json(), []);
  assert.deepEqual(calls, ["config", "list"]);
  service.getConfig = service.list = async () => undefined;
  for (const read of [config, history]) {
    const denied = await read();
    assert.equal(denied.status, 403);
    assert.equal(await denied.text(), "");
  }
  service.getConfig = service.list = async () => { throw Error("dummy-secret"); };
  for (const read of [config, history]) {
    const failed = await read();
    assert.equal(failed.status, 503);
    assert.deepEqual(await failed.json(), { error: "unavailable" });
  }
});

test("live starts accept exact targets and instructions and reject fixture flags or injected settings", async () => {
  const { calls, credentials, post, service } = setup();
  const own = await credentials();
  for (const data of [null, [], { scenario: "direct", harness: "kiro-cli", instruction: "change" },
    ...[{ repoId: "7" }, { repoId: 0 }, { repoId: 1.5 }, { repoId: Number.MAX_SAFE_INTEGER + 1 },
      { baseSha: "main" }, { baseSha: repo.sha.toUpperCase() }, { path: "" }, { path: "a".repeat(241) },
      { parentSha: "b".repeat(40) }, { taskId: "t", parentSha: "" }, { taskId: "t", parentSha: repo.sha },
      { taskId: "t", parentSha: "0".repeat(40) }, { taskId: "t", parentSha: "branch" }, { taskId: "../run" }, { harness: "codex-acp" }, { harness: "kiro-crew" }, { instruction: " " },
      { instruction: "あ".repeat(2800) }, { instruction: "a\0b" }, { scenario: "direct" }, { scenario: "retry" },
      { sample: false }, { ownerId: "other" }, { command: "run" }, { grantIncluded: true }, { token: "dummy-secret" },
    ].map(patch => ({ ...request, ...patch }))]) {
    assert.equal((await post(own, data)).status, 400);
  }
  assert.equal((await post(own, request, { "content-type": "text/plain" })).status, 400);
  assert.equal((await post(own, { ...request, instruction: "x".repeat(17000) })).status, 413);
  assert.deepEqual(calls, []);
  const next = { ...request, harness: "kiro-cli", taskId: "task-1" };
  const follow = { ...next, parentSha: "c".repeat(40) };
  for (const body of [request, next, follow]) {
    const response = await post(own, body);
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { id: "run-1" });
  }
  assert.deepEqual(calls, [{ ...request, taskId: undefined }, next, follow]);
  service.config.models = ["ollama"];
  for (const data of [next, { ...request, path: "other.md" }, { ...request, repoId: 8 },
    { ...request, baseSha: "b".repeat(40) }]) {
    assert.equal((await post(own, data)).status, 409);
  }
});

test("replayed starts cannot launch a second model turn, including after an ambiguous response", async () => {
  const { credentials, service, post } = setup();
  const own = await credentials();
  const key = { "Idempotency-Key": randomUUID() };
  const body = { ...request, harness: "kiro-cli" };
  const wait = Promise.withResolvers<string>();
  let starts = 0;
  service.start = async () => { starts++; return wait.promise; };
  for (const invalid of ["", "duplicate", "0".repeat(36)]) {
    assert.equal((await post(own, body, { "Idempotency-Key": invalid })).status, 400);
  }
  const accepted = post(own, body, key);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await post(own, body, key)).status, 409);
  wait.resolve("run-1");
  assert.equal((await accepted).status, 201);
  assert.equal((await post(own, { ...body, instruction: "changed" }, key)).status, 409);
  assert.equal((await post(own, body, key)).status, 409);
  assert.equal(starts, 1);
  service.start = async () => { starts++; throw Error(); };
  const unknown = { "Idempotency-Key": randomUUID() };
  assert.equal((await post(own, body, unknown)).status, 503);
  assert.equal((await post(own, body, unknown)).status, 409);
  assert.equal(starts, 2);
});

test("credential-shaped instructions are rejected before creating a Task without echoing the match", async () => {
  const { calls, credentials, post } = setup();
  const own = await credentials();
  const value = "Bearer " + "x".repeat(28);
  const blocked = await post(own, { ...request, instruction: value });
  assert.equal(blocked.status, 422);
  assert.deepEqual(await blocked.json(), { error: "sensitive" });
  assert.deepEqual(calls, []);
});

test("only the opted-in live service accepts a separate and fully pinned draft confirmation", async () => {
  const { service, calls, credentials, post } = setup();
  const headers = await credentials();
  const body = { action: "publish-draft", repoId: repo.id, repo: repo.name, branch: repo.branch, baseSha: repo.sha,
    headSha: "b".repeat(40), ciRunId: "ci-7", head: "iris/" + "c".repeat(64) };
  const send = (data: unknown = body, path = "publish") => post(headers, data, {}, "/runs/run-1/" + path);
  assert.equal((await send()).status, 403);
  service.publish = async (id, input, signal) => { calls.push([id, input]); return !signal.aborted; };
  assert.equal((await send()).status, 403);
  service.config.allowDraftPR = true;
  assert.equal((await send()).status, 403);
  Object.assign(service.config, { persistent: true, runtime: "flowers" });
  for (const bad of [
    { action: "approve" }, { repoId: "7" }, { repo: "other/project" }, { branch: "dev" }, { baseSha: "c".repeat(40) },
    { headSha: repo.sha }, { headSha: "0".repeat(40) }, { ciRunId: "" }, { head: "main" },
    { ownerId: "17" }, { draft: true }, { credential: "opaque" }, { head: undefined },
  ]) assert.equal((await send({ ...body, ...bad })).status, 400);
  assert.equal((await send({ headSha: body.headSha, ciRunId: body.ciRunId })).status, 400);
  assert.equal((await send(body, "approve")).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await send()).status, 204);
  assert.deepEqual(calls, [["run-1", body]]);
  service.publish = async () => false;
  assert.equal((await send()).status, 409);
  service.publish = async () => { throw Error("private diagnostic"); };
  const failed = await send();
  assert.equal(failed.status, 503);
  assert.doesNotMatch(await failed.text(), /private diagnostic/);
});
