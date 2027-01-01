import assert from "node:assert/strict";
import test from "node:test";
import { createApp, type Options } from "./app.ts";
import type { Run, RunRequest, TaskRef } from "../../packages/tasks/store.ts";

const ownerId = "user-A";
const taskId = "task.1";
const runId = "run_1";
const baseSha = "a".repeat(40);
const task = "/tasks/" + taskId;
const runs = task + "/runs";
const run = runs + "/" + runId;
const cancel = run + "/cancel";
const secret = "private-diagnostic";

function post(value: unknown) {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) };
}

function setup(enabledHarnesses?: Options["enabledHarnesses"]) {
  const requests: RunRequest[] = [];
  let saved: TaskRef | undefined;
  let current: Run | undefined;
  const checks: Parameters<Options["authorize"]>[0][] = [];
  const access = { actor: ownerId as string | undefined, allowed: true, reads: 0 };
  const store: Options["store"] = {
    async createTask(ownerId, taskId) {
      if (saved) return false;
      saved = { ownerId, taskId };
      return true;
    },
    async getTask(ownerId, taskId) {
      if (saved?.ownerId === ownerId && saved.taskId === taskId) return { ...saved, secret };
    },
    async createRun(ref, baseSha, request) {
      if (current || saved?.ownerId !== ref.ownerId || saved.taskId !== ref.taskId) return false;
      current = { ...ref, baseSha, state: "queued", attempt: null, sha: null };
      if (request) {
        requests.push(request);
        current.harness = request.harness;
      }
      return true;
    },
    async getRun(ref) {
      if (current?.ownerId === ref.ownerId && current.taskId === ref.taskId && current.runId === ref.runId) {
        return { ...current, secret };
      }
    },
    async cancel(ref) {
      if (current?.ownerId !== ref.ownerId || current.taskId !== ref.taskId || current.runId !== ref.runId
          || current.state !== "queued") return false;
      current.state = "cancelled";
      return true;
    },
  };
  const options: Options = {
    store, ownerId, enabledHarnesses,
    async authenticate() { access.reads++; return access.actor; },
    async authorize(check) { checks.push(check); return access.allowed; },
  };
  return { app: createApp(options), options, access, checks, store, requests };
}

test("authenticate and reauthorize each operation, expose only public fields, reject duplicate writes", async () => {
  const { app, checks, access } = setup();
  const created = await app.request("/tasks", post({ taskId }));
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { taskId });
  assert.equal((await app.request("/tasks", post({ taskId }))).status, 409);
  assert.deepEqual(await (await app.request(task)).json(), { taskId });
  const queued = await app.request(runs, post({ runId, baseSha }));
  assert.equal(queued.status, 201);
  assert.deepEqual(await queued.json(), { taskId, runId, baseSha });
  assert.equal((await app.request(runs, post({ runId, baseSha }))).status, 409);
  const read = await app.request(run);
  assert.equal(read.headers.get("cache-control"), "no-store");
  assert.deepEqual(await read.json(), { taskId, runId, baseSha, state: "queued", attempt: null, sha: null });
  assert.equal((await app.request(cancel, post({}))).status, 204);
  assert.equal((await app.request(cancel, post({}))).status, 409);
  assert.deepEqual(await (await app.request(run)).json(), { taskId, runId, baseSha, state: "cancelled", attempt: null, sha: null });
  assert.equal(access.reads, 9);
  assert.deepEqual(checks.map(c => c.operation),
    ["createTask", "createTask", "getTask", "createRun", "createRun", "getRun", "cancel", "cancel", "getRun"]);
  assert.deepEqual(checks[3], { operation: "createRun", ownerId, taskId, runId, baseSha });
  assert.deepEqual(checks[6], { operation: "cancel", ownerId, taskId, runId });
});

test("a selected harness is public but the instruction stays out of authorization, JSON and SSE", async () => {
  for (const harness of ["codex-acp", "kiro-cli", "kiro-crew"] as const) {
    const { app, checks, requests, store } = setup([harness]);
    await app.request("/tasks", post({ taskId }));
    const instruction = "猫".repeat(2730) + "!!"; // Exactly 8192 UTF-8 bytes.
    const selected = { runId, baseSha, harness };
    const created = await app.request(runs, post({ ...selected, instruction }));
    assert.equal(created.status, 201);
    assert.deepEqual(await created.json(), { taskId, ...selected });
    assert.deepEqual(checks.at(-1), { operation: "createRun", ownerId, taskId, ...selected });
    assert.deepEqual(requests, [{ harness, instruction }]);
    // Even a store accidentally returning the private column must not disclose it.
    const getRun = store.getRun;
    store.getRun = async ref => ({ ...(await getRun(ref))!, instruction });
    assert.deepEqual(await (await app.request(run)).json(),
      { taskId, ...selected, state: "queued", attempt: null, sha: null });
    const events = await app.request(run + "/events");
    const reader = events.body!.getReader();
    try {
      assert.equal(new TextDecoder().decode((await reader.read()).value),
        'data: {"state":"queued","attempt":null,"sha":null}\n\n');
    } finally { await reader.cancel(); }
    assert.ok(!JSON.stringify(checks).includes(instruction));
  }
});

test("model selection requires an explicit permitted pair and cannot smuggle execution settings", async () => {
  const valid = { runId, baseSha, harness: "codex-acp", instruction: "Fix it" };
  const { app, checks, options, requests, access } = setup(["codex-acp"]);
  for (const bad of [null, "codex-acp", ["unknown"]]) {
    assert.throws(() => createApp({ ...options, enabledHarnesses: bad } as Options), /configuration/);
  }
  for (const fields of [
    { harness: valid.harness }, { instruction: valid.instruction }, { ...valid, harness: "unknown" },
    { ...valid, harness: "" }, { ...valid, harness: null }, { ...valid, command: "ls" }, { ...valid, billing: "included" },
    ...["", "  \t \n", "a\0b", String.fromCharCode(0xd800), "猫".repeat(2731), false, null, {}]
      .map(instruction => ({ harness: valid.harness, instruction })),
  ]) {
    assert.equal((await app.request(runs, post({ runId, baseSha, ...fields }))).status, 400);
  }
  for (const [request, size] of [[valid, 16_384], [{ runId, baseSha }, 1024]] as const) {
    const init = post(request);
    assert.equal((await app.request(runs, { ...init, body: " ".repeat(size) + init.body })).status, 400);
  }
  assert.equal((await setup().app.request(runs, post(valid))).status, 403);
  assert.equal((await app.request(runs, post({ ...valid, harness: "kiro-crew" }))).status, 403);
  assert.deepEqual(checks, []);
  await app.request("/tasks", post({ taskId }));
  access.actor = "user-B";
  assert.equal((await app.request(runs, post(valid))).status, 403);
  access.actor = ownerId;
  access.allowed = false;
  assert.equal((await app.request(runs, post(valid))).status, 403);
  assert.deepEqual(requests, []);
});

test("no anonymous fallback, spoofed identity or access after revocation", async () => {
  const { app, options, checks, access } = setup();
  for (const invalid of [{ authenticate: undefined }, { authorize: undefined }, { ownerId: "" }]) {
    assert.throws(() => createApp({ ...options, ...invalid } as Options), /configuration/);
  }
  access.actor = undefined;
  assert.equal((await app.request(task, { headers: { "X-Owner-Id": ownerId } })).status, 401);
  access.actor = "user-B";
  assert.equal((await app.request("/tasks", post({ taskId }))).status, 403);
  assert.equal(checks.length, 0);
  access.actor = ownerId;
  assert.equal((await app.request("/tasks", post({ taskId }))).status, 201);
  assert.equal((await app.request(runs, post({ runId, baseSha }))).status, 201);
  access.allowed = false;
  for (const [url, init] of [
    ["/tasks", post({ taskId })], [task], [runs, post({ runId, baseSha })], [run], [cancel, post({})],
  ] as const) {
    const denied = await app.request(url, init);
    assert.equal(denied.status, 403);
    assert.deepEqual(await denied.json(), { error: "forbidden" });
  }
  access.allowed = true;
  assert.equal((await app.request(cancel, post({}))).status, 204);
});

test("invalid IDs, unknown fields, malformed or oversized JSON and unpinned refs never reach authorization", async () => {
  const { app, checks } = setup();
  for (const taskId of ["", ".hidden", "a/b", "x".repeat(129), 2, null]) {
    assert.equal((await app.request("/tasks", post({ taskId }))).status, 400);
  }
  for (const [url, init] of [
    ["/tasks", post({ taskId, ownerId })], ["/tasks", { method: "POST", body: JSON.stringify({ taskId }) }],
    ["/tasks", { ...post({}), body: "{" }], ["/tasks", { ...post({}), body: " ".repeat(1024) + JSON.stringify({ taskId }) }],
    [task + "?ownerId=user-B"], [task + "%2Fother"], [runs + "/$run"], [runs, post({ runId: "-bad", baseSha })],
    [runs, post({ runId, baseSha: "main" })], [runs, post({ runId, baseSha, repo: "other/repo" })],
    [cancel, post({ ownerId })], [cancel, post([])], [cancel, { method: "POST" }],
  ] as const) assert.equal((await app.request(url, init)).status, 400, url);
  assert.deepEqual(checks, []);
});

test("foreign or mismatched rows are indistinguishable from missing rows", async () => {
  const { app, store } = setup();
  assert.equal((await app.request(task)).status, 404);
  assert.equal((await app.request(run)).status, 404);
  store.getTask = async () => ({ ownerId: "user-B", taskId });
  store.getRun = async () => ({ ownerId, taskId, runId: "another", baseSha, state: "running", attempt: 1, sha: baseSha });
  for (const url of [task, run]) {
    const response = await app.request(url);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "not_found" });
  }
});

test("authentication, permission and store errors fail closed without leaking details", async () => {
  const { options } = setup();
  const fail = async (): Promise<never> => { throw new Error(secret); };
  for (const override of [{ authenticate: fail }, { authorize: fail }, { store: { ...options.store, getRun: fail } }]) {
    const response = await createApp({ ...options, ...override }).request(run);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { error: "unavailable" });
  }
  const app = createApp({ ...options, authorize: async () => "yes" as unknown as boolean });
  assert.equal((await app.request(run)).status, 403);
});

test("a syntactically valid commit still requires repository approval before inserting a Run", async () => {
  const { options, store } = setup();
  let writes = 0;
  store.createRun = async () => { writes++; return true; };
  const app = createApp({
    ...options,
    authorize: async check => check.operation === "createRun" && check.baseSha === baseSha,
  });
  assert.equal((await app.request(runs, post({ runId, baseSha: "b".repeat(40) }))).status, 403);
  assert.equal(writes, 0);
  assert.equal((await app.request(runs, post({ runId, baseSha }))).status, 201);
  assert.equal(writes, 1);
});

test("malformed Run values cannot be used to disclose arbitrary data", async () => {
  const { app, store } = setup();
  store.getRun = async ref => ({ ...ref, baseSha, state: "running", attempt: 1, sha: secret });
  const response = await app.request(run);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "unavailable" });
  store.getRun = async ref => ({ ...ref, baseSha, state: "queued", attempt: null, sha: null,
    harness: secret as Run["harness"] });
  const invalid = await app.request(run);
  assert.equal(invalid.status, 503);
  assert.deepEqual(await invalid.json(), { error: "unavailable" });
});
