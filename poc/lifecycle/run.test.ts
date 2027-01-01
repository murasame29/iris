import assert from "node:assert/strict";
import { test } from "node:test";
import type { Report } from "../ci/verify.ts";
import { createRun } from "./run.ts";

const ids = { taskId: "task-a", runId: "run-a" };
const spec = { ...ids, baseSha: "a".repeat(40) };
const base = { attempt: 0, sha: spec.baseSha, ciRunId: "ci-0" };
const fix = { attempt: 1, sha: "b".repeat(40), ciRunId: "ci-1" };
const retry = { attempt: 2, sha: "c".repeat(40), ciRunId: "ci-2" };

function event(job: typeof base, success = false) {
  const report: Report = {
    sha: job.sha, runId: job.ciRunId, status: success ? "passed" : "failed",
    tests: 2, passed: success ? 2 : 0, exit: success ? 0 : 1, log: ["not for disclosure"],
  };
  return { ...ids, attempt: job.attempt, eventId: "event-" + job.attempt, report };
}

function start() {
  let cleaned = 0;
  const run = createRun(spec, () => { cleaned++; });
  assert.equal(run.track(base), true);
  assert.equal(run.receive(event(base)), "repair");
  return { run, cleanups: () => cleaned };
}

test("only the registered Task, Run, attempt, commit and CI execution can complete the fix", async () => {
  const { run, cleanups } = start();
  assert.equal(run.receive(event(base)), "ignored");
  assert.equal(run.track(retry), false);
  assert.equal(run.track({ ...fix, sha: base.sha }), false);
  assert.equal(run.track({ ...fix, ciRunId: base.ciRunId }), false);
  assert.equal(run.track(fix), true);
  assert.equal(run.track(fix), false);
  const success = event(fix, true);
  for (const other of [
    event(base), { ...success, report: undefined }, { ...success, taskId: "task-b" }, { ...success, runId: "run-b" },
    { ...success, attempt: 0 }, { ...success, eventId: event(base).eventId },
    { ...success, report: { ...success.report, sha: base.sha } },
    { ...success, report: { ...success.report, runId: base.ciRunId } },
  ]) assert.equal(run.receive(other), "ignored");
  assert.equal(run.state, "testing");
  assert.equal(await run.artifact(() => true), undefined);
  assert.equal(run.receive(success), "succeeded");
  assert.equal(run.receive({ ...success, eventId: "redelivery" }), "ignored");
  assert.equal(run.track(retry), false);
  assert.deepEqual(await run.artifact(async () => true), { ...spec, ...fix, tests: 2, passed: 2 });
  assert.equal(cleanups(), 1);
});

test("the first fix may be corrected once, including when failure notifications are replayed", () => {
  for (const passes of [false, true]) {
    const { run, cleanups } = start();
    assert.equal(run.track(fix), true);
    assert.equal(run.receive(event(fix)), "repair");
    assert.equal(run.receive(event(fix)), "ignored");
    assert.equal(run.track(retry), true);
    assert.equal(run.receive(event(fix)), "ignored");
    assert.equal(run.receive(event(retry, passes)), passes ? "succeeded" : "failed");
    assert.equal(run.receive(event(retry)), "ignored");
    assert.equal(run.track({ attempt: 3, sha: "d".repeat(40), ciRunId: "ci-3" }), false);
    assert.equal(cleanups(), 1);
  }
});

test("zero tests, filters and inconclusive reports never trigger work or a successful result", async () => {
  for (const patch of [
    { status: "empty", tests: 0, passed: 0 }, { status: "skipped", tests: 0, passed: 0, exit: null },
    { status: "invalid" }, { tests: 0 }, { passed: 1 }, { status: "failed", exit: 1, tests: 0, passed: 0 },
  ] as const) {
    const { run, cleanups } = start();
    run.track(fix);
    const message = event(fix, true);
    assert.equal(run.receive({ ...message, report: { ...message.report, ...patch } }), "failed");
    assert.equal(run.track(retry), false);
    assert.equal(await run.artifact(() => true), undefined);
    assert.equal(cleanups(), 1);
  }
});

test("a wrong base commit or an already passing baseline cannot authorize a fix", () => {
  const run = createRun(spec);
  assert.equal(run.track({ ...base, sha: fix.sha }), false);
  assert.equal(run.track(base), true);
  assert.equal(run.receive(event(base, true)), "failed");
  assert.equal(run.track(fix), false);
});

test("cancellation and revocation stop both pending and in-flight work and clean up once", async () => {
  for (const stop of ["cancel", "revoke"] as const) {
    for (const testing of [true, false]) {
      const { run, cleanups } = start();
      if (testing) run.track(fix);
      run[stop]();
      run[stop]();
      assert.equal(run.state, stop === "cancel" ? "cancelled" : "revoked");
      assert.equal(run.track(fix), false);
      assert.equal(run.receive(event(fix, true)), "ignored");
      assert.equal(await run.artifact(() => true), undefined);
      assert.equal(cleanups(), 1);
    }
  }
});

test("loss of access overrides an outstanding check and regrant cannot recover an old artifact", async () => {
  for (const deny of [() => false, async () => { throw new Error("unavailable"); }]) {
    const { run, cleanups } = start();
    run.track(fix);
    run.receive(event(fix, true));
    const late = Promise.withResolvers<boolean>();
    const pending = run.artifact(() => late.promise);
    assert.equal(await run.artifact(deny), undefined);
    late.resolve(true);
    assert.equal(await pending, undefined);
    assert.equal(await run.artifact(() => true), undefined);
    assert.equal(run.state, "revoked");
    assert.equal(cleanups(), 1);
  }
});

test("cleanup failure is visible and cannot publish a successful artifact", async () => {
  const run = createRun(spec, () => { throw new Error("cleanup failed"); });
  run.track(base);
  run.receive(event(base));
  run.track(fix);
  assert.throws(() => run.receive(event(fix, true)), /cleanup failed/);
  assert.equal(run.state, "failed");
  assert.equal(await run.artifact(() => true), undefined);
});
