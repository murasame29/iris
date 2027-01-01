import assert from "node:assert/strict";
import { test } from "node:test";
import type { Run } from "../../packages/tasks/store.ts";
import { execute, type Options } from "./run.ts";

const input = { ownerId: "A", taskId: "task-1", runId: "run-1", attempt: 0, sha: "a".repeat(40) };
const uid = "8703d71e-ffaf-4acb-83b9-3c26a125d72e";

function setup() {
  const control = new AbortController();
  const events: string[] = [];
  const row: Run = { ...input, baseSha: input.sha, state: "queued", attempt: null, sha: null };
  const options: Options = {
    signal: control.signal, deadline: Date.now() + 60_000,
    store: {
      async claim(a) {
        if (row.state !== "queued") return false;
        events.push("claim");
        Object.assign(row, a, { state: "running" });
        return true;
      },
      async getRun() { return { ...row }; },
      async cancelAttempt(a) {
        if (row.state !== "running" || row.attempt !== a.attempt || row.sha !== a.sha) return false;
        events.push("cancel");
        row.state = "cancelled";
        return true;
      },
      async finish(a, result) {
        if (row.state !== "running" || row.attempt !== a.attempt || row.sha !== a.sha) return false;
        events.push(result);
        row.state = result;
        return true;
      },
    },
    async authorize() { events.push("check"); return true; },
    sandbox: {
      async create() { events.push("create"); return uid; },
      async execute(_a, id) { events.push("execute " + id); return true; },
      async remove(_a, id) { events.push("remove " + id); },
    },
  };
  return { options, events, row, control };
}

test("concurrent deliveries and a restarted worker launch once, clean up before publication", async () => {
  const { options, events } = setup();
  const results = await Promise.all([execute(input, options), execute(input, options)]);
  assert.deepEqual(results.sort(), ["not_claimed", "succeeded"]);
  assert.equal(await execute(input, options), "not_claimed");
  assert.deepEqual(events, ["claim", "check", "create", "check", "execute " + uid, "remove " + uid, "check", "succeeded"]);
});

test("an existing running row or an ambiguous claim never starts external work", async () => {
  const { options, events, row } = setup();
  row.state = "running";
  assert.equal(await execute(input, options), "not_claimed");
  options.store.claim = async () => { throw Error("lost commit"); };
  assert.equal(await execute(input, options), "failed");
  assert.deepEqual(events, []);
});

test("denied or unavailable authorization prevents the next step at all three boundaries", async () => {
  for (const deny of [1, 2, 3]) {
    const { options, events } = setup();
    let checks = 0;
    options.authorize = async () => {
      if (++checks !== deny) return true;
      if (deny === 2) throw Error("authorization unavailable");
      return false;
    };
    assert.equal(await execute(input, options), "cancelled");
    assert.equal(events.includes("create"), deny > 1);
    assert.equal(events.includes("execute " + uid), deny > 2);
    assert.equal(events.includes("remove " + uid), deny > 1);
    assert.equal(events.at(-1), "cancel");
  }
});

test("a late create after abort is still removed using the original UID", async () => {
  const { options, control, events } = setup();
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<string>();
  options.sandbox.create = async () => { started.resolve(); return response.promise; };
  const pending = execute(input, options);
  await started.promise;
  control.abort();
  response.resolve(uid);
  assert.equal(await pending, "cancelled");
  assert.deepEqual(events, ["claim", "check", "remove " + uid, "cancel"]);
});

test("a changed attempt during provisioning cannot receive input or be cancelled by the old worker", async () => {
  const { options, row, events } = setup();
  options.sandbox.create = async () => { row.attempt = 1; return uid; };
  assert.equal(await execute(input, options), "failed");
  assert.deepEqual(events, ["claim", "check", "check", "remove " + uid]);
});

test("stop, deadline and API cancellation interrupt a stuck worker and remove its Sandbox", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  for (const cause of ["signal", "deadline", "api"]) {
    const { options, events, row, control } = setup();
    const started = Promise.withResolvers<AbortSignal>();
    options.sandbox.execute = async (_run, _uid, signal) => {
      started.resolve(signal);
      return new Promise<boolean>(() => {});
    };
    const pending = execute(input, options);
    const signal = await started.promise;
    if (cause === "signal") control.abort();
    if (cause === "deadline") t.mock.timers.tick(60_000);
    if (cause === "api") { row.state = "cancelled"; t.mock.timers.tick(1000); }
    assert.equal(await pending, "cancelled");
    assert.equal(signal.aborted, true);
    assert.equal(row.state, "cancelled");
    assert.equal(events.filter(e => e === "remove " + uid).length, 1);
  }
});

test("periodic denial or an unresponsive authorization check stops an active Sandbox", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  for (const cause of ["revoked", "timeout", "api"]) {
    const { options, events } = setup();
    const started = Promise.withResolvers<void>();
    const recheck = Promise.withResolvers<AbortSignal>();
    let requests = 0;
    options.authorize = async (_attempt, signal) => {
      if (++requests <= 2) return true;
      recheck.resolve(signal);
      return cause === "revoked" ? false : new Promise<boolean>(() => {});
    };
    options.sandbox.execute = async () => { started.resolve(); return new Promise<boolean>(() => {}); };
    const pending = execute(input, options);
    await started.promise;
    t.mock.timers.tick(5000);
    const check = await recheck.promise;
    if (cause === "timeout") t.mock.timers.tick(5000);
    if (cause === "api") {
      await options.store.cancelAttempt(input);
      // Let the first asynchronous database inspection schedule its next poll.
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(1000);
    }
    assert.equal(await pending, "cancelled");
    if (cause !== "revoked") assert.equal(check.aborted, true);
    assert.equal(events.filter(e => e === "remove " + uid).length, 1);
    assert.ok(!events.includes("succeeded"));
  }
});

test("a stop or deadline while finish waits for the Run lock cancels the exact attempt", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  for (const cause of ["stop", "deadline"]) {
    const { options, control, events, row } = setup();
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const finish = options.store.finish;
    options.store.finish = async (attempt, outcome, guard) => {
      waiting.resolve();
      await release.promise;
      if (guard?.() === false) {
        await options.store.cancelAttempt(attempt);
        return false;
      }
      return finish(attempt, outcome);
    };
    const pending = execute(input, options);
    await waiting.promise;
    if (cause === "stop") control.abort();
    else t.mock.timers.setTime(options.deadline); // The deadline timer has not fired yet.
    release.resolve();
    assert.equal(await pending, "cancelled");
    assert.equal(row.state, "cancelled");
    assert.ok(!events.includes("succeeded"));
    assert.equal(events.filter(event => event === "cancel").length, 1);
  }
});

test("a stop or deadline while retry waits for a lock cannot authorize the next attempt", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  for (const cause of ["stop", "deadline"]) {
    const { options, control, events, row } = setup();
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    options.sandbox.execute = async () => "retry" as const;
    options.store.retry = async (attempt, guard) => {
      waiting.resolve();
      await release.promise;
      if (guard?.() !== false) return true;
      await options.store.cancelAttempt(attempt);
      return false;
    };
    const pending = execute(input, options);
    await waiting.promise;
    if (cause === "stop") control.abort();
    else t.mock.timers.setTime(options.deadline);
    release.resolve();
    assert.equal(await pending, "cancelled");
    assert.equal(row.state, "cancelled");
    assert.equal(row.attempt, 0);
    assert.equal(events.filter(event => event === "cancel").length, 1);
  }
});

test("a past deadline prevents provisioning, even before the timer fires", async () => {
  const { options, events } = setup();
  options.deadline = Date.now() - 1;
  assert.equal(await execute(input, options), "cancelled");
  assert.deepEqual(events, ["claim", "cancel"]);
});

test("provisioning, execution, cleanup and final database failures cannot report success", async () => {
  for (const failure of ["create", "execute", "remove", "uid", "finish"]) {
    const { options, events, row } = setup();
    const fail = async () => { throw Error("private diagnostics"); };
    if (failure === "create") options.sandbox.create = fail;
    if (failure === "execute") options.sandbox.execute = fail;
    if (failure === "remove") options.sandbox.remove = fail;
    if (failure === "uid") options.sandbox.create = async () => "";
    if (failure === "finish") options.store.finish = async () => false;
    const result = await execute(input, options);
    assert.equal(result, failure === "remove" || failure === "uid" ? "cleanup_failed" : "failed");
    assert.equal(row.state, failure === "finish" ? "running" : "failed");
    assert.equal(events.includes("remove " + uid), failure === "execute" || failure === "finish");
    assert.ok(!events.includes("succeeded"));
  }
});
