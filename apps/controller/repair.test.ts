import assert from "node:assert/strict";
import { test } from "node:test";
import { createHarnesses, type Driver } from "../../packages/harness/index.ts";
import { taskStore, type Run } from "../../packages/tasks/store.ts";
import { withTestDatabase } from "../../packages/tasks/test-database.ts";
import { repair, type RepairOptions } from "./repair.ts";

const ref = { ownerId: "owner", taskId: "task", runId: "run" };
const request = { harness: "codex-acp", instruction: "Fix the failing tests" } as const;
const shas = ["a", "b", "c"].map(letter => letter.repeat(40));

function setup(passAt = 1, billing: Driver["billing"] = "offline") {
  const events: string[] = [];
  const row: Run = { ...ref, baseSha: shas[0], state: "queued", attempt: null, sha: null, harness: request.harness };
  const controller = new AbortController();
  const driver: Driver = {
    billing,
    async run(input) {
      events.push("edit " + input.sha[0]);
      return { kind: "replacement", text: "untrusted change" };
    },
  };
  const options: RepairOptions = {
    signal: controller.signal, deadline: Date.now() + 60_000,
    harnesses: createHarnesses({ [request.harness]: driver }),
    store: {
      async createTask() { return false; }, async createRun() { return false; },
      async getTask() { return undefined; }, async cancel() { return false; },
      async getRun() { return { ...row }; }, async getRequest() { return request; },
      async claim(a) {
        if (a.attempt !== (row.attempt ?? -1) + 1 || row.state !== (a.attempt ? "retryable" : "queued")) return false;
        events.push("claim " + a.attempt);
        Object.assign(row, a, { state: "running" });
        return true;
      },
      async retry(a) {
        events.push("retry " + a.attempt);
        row.state = "retryable";
        return true;
      },
      async cancelAttempt() { row.state = "cancelled"; return true; },
      async finish(a, state, guard) {
        if (row.state !== "running" || row.sha !== a.sha || guard?.() === false) return false;
        row.state = state;
        events.push(state);
        return true;
      },
    },
    async authorize() { return true; },
    async create(a) { events.push("create " + a.attempt); return "uid-" + a.attempt; },
    async remove(_a, uid) { events.push("remove " + uid); },
    async current(a, uid) { return uid === "uid-" + a.attempt; },
    async check(a) {
      events.push("check " + a.sha[0]);
      const ok = a.attempt === passAt;
      return { sha: a.sha, runId: "ci-" + a.attempt, tests: 2, passed: ok ? 2 : 1,
        exit: ok ? 0 : 1, status: ok ? "passed" : "failed" };
    },
    async apply(a, _uid, proposal) {
      if (proposal.kind !== "replacement" || proposal.text !== "untrusted change") throw Error("invalid proposal");
      events.push("apply " + a.attempt);
      return shas[a.attempt + 1];
    },
    async grantIncluded() { events.push("grant"); return true; },
  };
  return { options, events, row, controller };
}

test("one claim sequence checks the exact new commit, disposing each Sandbox before the next claim", async () => {
  const { options, events, row } = setup();
  const results = await Promise.all([repair(ref, options), repair(ref, options)]);
  assert.deepEqual(results.sort(), ["not_claimed", "succeeded"]);
  assert.equal(await repair(ref, options), "not_claimed");
  assert.deepEqual(events, [
    "claim 0", "create 0", "check a", "edit a", "apply 0", "remove uid-0", "retry 0",
    "claim 1", "create 1", "check b", "remove uid-1", "succeeded",
  ]);
  assert.equal(row.sha, shas[1]);
});

test("one offline correction is allowed and the second fix is final, even when CI still fails", async () => {
  for (const passAt of [2, 3]) {
    const { options, events, row } = setup(passAt);
    assert.equal(await repair(ref, options), passAt === 2 ? "succeeded" : "failed");
    assert.deepEqual(events.filter(e => e.startsWith("edit")), ["edit a", "edit b"]);
    assert.deepEqual(events.filter(e => e.startsWith("check")), ["check a", "check b", "check c"]);
    assert.equal(row.attempt, 2);
  }
});

test("an included driver grant for the first edit is not reused to fund an automatic correction", async () => {
  const { options, events } = setup(2, "included");
  assert.equal(await repair(ref, options), "failed");
  assert.deepEqual(events.filter(e => e === "grant" || e.startsWith("edit")), ["grant", "edit a"]);
  assert.equal(events.at(-2), "remove uid-1");
});

test("cancelling during the final Sandbox UID check prevents an included driver from starting", async () => {
  const { options, events, row } = setup(1, "included");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  options.current = async () => {
    if (events.includes("grant")) {
      entered.resolve();
      await release.promise;
    }
    return true;
  };
  const result = repair(ref, options);
  await entered.promise;
  row.state = "cancelled"; // API commit, before the controller's next periodic read.
  release.resolve();
  assert.equal(await result, "cancelled");
  assert.deepEqual(events, ["claim 0", "create 0", "check a", "grant", "remove uid-0"]);
});

test("an absent, unsupported, inconsistent, running or foreign selection never claims work", async () => {
  for (const change of ["none", "unavailable", "other", "running", "owner", "empty"]) {
    const { options, events, row } = setup();
    if (change === "none") options.store.getRequest = async () => undefined;
    if (change === "unavailable") options.harnesses = createHarnesses({});
    if (change === "other") row.harness = "kiro-cli";
    if (change === "running") row.state = "running";
    if (change === "owner") row.ownerId = "other-owner";
    if (change === "empty") options.store.getRequest = async () => ({ ...request, instruction: "" });
    assert.equal(await repair(ref, options), "not_claimed");
    assert.deepEqual(events, []);
  }
});

test("baseline success, skipped or ambiguous CI cannot trigger an edit", async () => {
  for (const patch of [{ status: "passed", passed: 2, exit: 0 }, { status: "skipped" },
    { sha: shas[1] }, { tests: 0, passed: 0 }, { tests: 1.5 }, { passed: -1 }, { passed: 2 },
    { exit: null }, { exit: 2 }, { runId: " " }]) {
    const { options, events } = setup();
    const check = options.check;
    options.check = async (...args) => ({ ...await check(...args), ...patch });
    assert.equal(await repair(ref, options), "failed");
    assert.ok(!events.includes("edit a"));
    assert.equal(events.at(-2), "remove uid-0");
  }
});

test("a stale job, filtered suite, wrong SHA or inconsistent result cannot pass the final check", async () => {
  for (const patch of [{ runId: "ci-0" }, { tests: 1, passed: 1 }, { sha: shas[0] },
    { passed: 1 }, { exit: 1 }, { status: "skipped" }]) {
    const { options, events } = setup();
    const check = options.check;
    options.check = async (...args) => ({ ...await check(...args), ...(args[0].attempt ? patch : {}) });
    assert.equal(await repair(ref, options), "failed");
    assert.equal(events.at(-2), "remove uid-1");
    assert.ok(!events.includes("succeeded"));
  }
});

test("invalid edits, loss of the original Sandbox and failed cleanup cannot start another attempt", async () => {
  for (const cause of ["bad-sha", "old-sha", "cleanup", "revoked", "changed-uid", "stop"]) {
    const { options, events, controller } = setup();
    if (cause === "bad-sha" || cause === "old-sha") options.apply = async () => cause === "bad-sha" ? "HEAD" : shas[0];
    if (cause === "cleanup") options.remove = async () => { throw Error("cleanup failed"); };
    if (cause === "revoked") options.authorize = async () => !events.includes("edit a");
    if (cause === "changed-uid") options.current = async () => !events.includes("edit a");
    if (cause === "stop") options.apply = async () => { controller.abort(); return shas[1]; };
    const result = await repair(ref, options);
    assert.equal(result, cause === "cleanup" ? "cleanup_failed" : cause.endsWith("sha") ? "failed" : "cancelled");
    assert.ok(!events.includes("retry 0") && !events.includes("claim 1"));
    if (cause === "revoked" || cause === "changed-uid") assert.ok(!events.includes("apply 0"));
  }
});

test("a reused Sandbox UID or a repeated commit cannot advance the repair", async () => {
  for (const problem of ["uid", "sha"]) {
    const { options, events } = setup(2);
    if (problem === "uid") {
      options.create = async () => "same-uid";
      options.current = async () => true;
    } else {
      options.apply = async a => a.attempt ? shas[0] : shas[1];
    }
    assert.equal(await repair(ref, options), "failed");
    assert.ok(!events.includes("claim 2"));
    if (problem === "uid") assert.ok(!events.includes("check b"));
  }
});

test("PostgreSQL keeps one repair history across competing controllers and a reconnect",
  { skip: !process.env.IRIS_TEST_DATABASE_URL && "set IRIS_TEST_DATABASE_URL" }, async () => {
    await withTestDatabase(async (pool, connect) => {
      const { options, events } = setup(2);
      const store = taskStore(pool);
      assert.equal(await store.createTask(ref.ownerId, ref.taskId), true);
      assert.equal(await store.createRun(ref, shas[0], request), true);
      options.store = store;
      const race = await Promise.all([repair(ref, options), repair(ref, options)]);
      assert.deepEqual(race.sort(), ["not_claimed", "succeeded"]);
      assert.deepEqual(events.filter(e => e.startsWith("edit")), ["edit a", "edit b"]);
      const fresh = connect();
      try {
        options.store = taskStore(fresh);
        assert.equal(await repair(ref, options), "not_claimed");
        assert.equal((await options.store.getRun(ref))?.sha, shas[2]);
        const { rows } = await fresh.query(
          "SELECT attempt, sha, outcome FROM iris_attempts WHERE run_id = $1 ORDER BY attempt", [ref.runId]);
        assert.deepEqual(rows, shas.map((sha, attempt) => ({ attempt, sha, outcome: attempt < 2 ? "failed" : "succeeded" })));
      } finally { await fresh.end(); }
    });
  });
