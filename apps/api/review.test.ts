import assert from "node:assert/strict";
import { test } from "node:test";
import type { Review } from "../../packages/internal-git/review.ts";
import type { Run } from "../../packages/tasks/store.ts";
import { createApp, type Options } from "./app.ts";

const ref = { ownerId: "user-A", taskId: "task-1", runId: "run-1" };
const path = "/tasks/task-1/runs/run-1/review";
const sha = "a".repeat(40);
const baseSha = "b".repeat(40);
const other = "c".repeat(40);
const patch = "diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-old\n+new\n";
const ci = { sha, runId: "ci-1", jobId: "job-1", workflowSha: "d".repeat(40),
  tests: 2, passed: 2, exit: 0, conclusion: "success" } as const;

function setup() {
  const calls: string[] = [];
  const access = { actor: ref.ownerId as string | undefined, allowed: true };
  const run: Run = { ...ref, state: "succeeded", attempt: 1, baseSha, sha };
  const record: Review = { ...ref, attempt: 1, baseSha, sha, patch, ci: { ...ci } };
  const unexpected = async (): Promise<never> => { throw Error("unexpected write"); };
  const options: Options = {
    ownerId: ref.ownerId,
    store: {
      createTask: unexpected, getTask: unexpected, createRun: unexpected, cancel: unexpected,
      async getRun() { calls.push("read"); return { ...run, instruction: "private" }; },
    },
    async authenticate() { calls.push("authenticate"); return access.actor; },
    async authorize(check) {
      calls.push("authorize");
      return access.allowed && check.operation === "getRun" && check.ownerId === ref.ownerId
        && check.taskId === ref.taskId && check.runId === ref.runId;
    },
    async review(key) {
      calls.push("review");
      assert.deepEqual(key, ref);
      return record;
    },
  };
  return { options, calls, access, run, record };
}

async function denied(response: Response, status: number) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.doesNotMatch(await response.text(), /diff --git|user-A|private|ci-1/);
}

test("review uses separate authorization and Run checks and copies only public fields", async () => {
  const { options, calls, record } = setup();
  Object.assign(record, { token: "private", instruction: "private" });
  Object.assign(record.ci, { log: "private", toJSON: () => ({ private: "secret" }) });
  const response = await createApp(options).request(path);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { taskId: ref.taskId, runId: ref.runId, attempt: 1, baseSha, sha, patch, ci });
  assert.deepEqual(calls, ["authenticate", "authorize", "read", "review", "read", "authenticate", "authorize"]);
});

test("no source, missing authority, or an ineligible Run cannot trigger a private review lookup", async () => {
  const { options, calls, access } = setup();
  await denied(await createApp({ ...options, review: undefined }).request(path), 404);
  const app = createApp(options);
  access.actor = undefined;
  await denied(await app.request(path), 401);
  access.actor = "other";
  await denied(await app.request(path), 403);
  access.actor = ref.ownerId;
  access.allowed = false;
  await denied(await app.request(path), 403);
  await denied(await app.request(path + "?attempt=1"), 400);
  assert.ok(!calls.includes("read") && !calls.includes("review"));

  for (const change of [{ ownerId: "other" }, { taskId: "other" }, { runId: "other" },
    { state: "running" }, { state: "failed" }, { state: "cancelled" }, { attempt: 0 },
    { attempt: null }, { sha: null }, { sha: baseSha }]) {
    const fixture = setup();
    Object.assign(fixture.run, change);
    await denied(await createApp(fixture.options).request(path), 404);
    assert.ok(!fixture.calls.includes("review"));
  }
});

test("a different owner, stale attempt, mismatched SHA or incomplete CI result is never disclosed", async () => {
  for (const change of [{ ownerId: "other" }, { taskId: "other" }, { runId: "other" }, { attempt: 2 },
    { baseSha: other }, { sha: other, ci: { ...ci, sha: other } }, { patch: "" },
    ...[{ sha: other }, { exit: 1 }, { conclusion: "skipped" }, { tests: 0, passed: 0 },
      { passed: 1 }, { jobId: "" }, { runId: "" }, { workflowSha: "main" }].map(fields => ({ ci: { ...ci, ...fields } }))]) {
    const { options, record } = setup();
    Object.assign(record, change);
    await denied(await createApp(options).request(path), 404);
  }
});

test("a delayed review cannot outlive access, disconnection or the successful Run it describes", async () => {
  for (const cause of ["session", "owner", "permission", "abort", "state", "attempt", "base", "sha", "task"]) {
    const { options, access, run, record } = setup();
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Review>();
    const stop = new AbortController();
    options.review = async () => { started.resolve(); return response.promise; };
    const pending = createApp(options).request(path, { signal: stop.signal });
    await started.promise;
    if (cause === "session") access.actor = undefined;
    if (cause === "owner") access.actor = "other";
    if (cause === "permission") access.allowed = false;
    if (cause === "abort") stop.abort();
    if (cause === "state") run.state = "cancelled";
    if (cause === "attempt") run.attempt = 2;
    if (cause === "base") run.baseSha = other;
    if (cause === "sha") run.sha = other;
    if (cause === "task") run.taskId = "other";
    response.resolve(record);
    await denied(await pending, cause === "session" ? 401 : ["owner", "permission", "abort"].includes(cause) ? 403 : 404);
  }
});

test("lookup and reauthorization failures never include the patch or internal diagnostics", async () => {
  for (const failure of ["source", "read", "auth", "permission"]) {
    const { options, record } = setup();
    const fail = async (): Promise<never> => { throw Error("private diagnostic"); };
    let loaded = false;
    options.review = async () => {
      if (failure === "source") return fail();
      if (failure === "read") options.store.getRun = fail;
      loaded = true;
      return record;
    };
    if (failure === "auth") options.authenticate = async () => loaded ? fail() : ref.ownerId;
    if (failure === "permission") options.authorize = async () => loaded ? fail() : true;
    await denied(await createApp(options).request(path), 503);
  }
});
