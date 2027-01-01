import assert from "node:assert/strict";
import { test } from "node:test";
import { draftApprovals, type Current, type Draft } from "./draft.ts";

const target = { repoId: 42, repo: "iris/example", branch: "release/1.x", baseSha: "a".repeat(40) };
const attempt = { ownerId: "1001", taskId: "task-a", runId: "run-a", attempt: 1, sha: "b".repeat(40) };
const draft: Draft = { ...attempt, ...target, ciRunId: "201", ciJobId: "301", workflowSha: "c".repeat(40), tests: 2 };
const live: Current = {
  target, headSha: attempt.sha, run: { ...attempt, baseSha: target.baseSha, state: "succeeded" },
  ci: { sha: attempt.sha, runId: "201", jobId: "301", workflowSha: draft.workflowSha,
    conclusion: "success", exit: 0, tests: 2, passed: 2 },
};
const owner = attempt.ownerId;
const checks = { current: async () => live, canWrite: async () => true };

test("only the owner consumes the frozen approval once, after a fresh permission check", async () => {
  let calls = 0;
  const gate = draftApprovals({ ...checks, canWrite: async d => { calls++; return d.ownerId === owner; } });
  const input = { ...draft, token: "must-not-be-copied" };
  assert.equal(gate.register("approval", input), true);
  input.sha = "d".repeat(40);
  assert.equal(gate.register("approval", input), false);
  assert.equal(await gate.consume("missing", owner), undefined);
  assert.equal(await gate.consume("approval", "other"), undefined);
  assert.equal(gate.cancel("approval", "other"), false);
  assert.equal(calls, 0);
  const results = await Promise.all(Array.from({ length: 8 }, () => gate.consume("approval", owner)));
  assert.deepEqual(results.filter(Boolean), [draft]);
  assert.ok(Object.isFrozen(results.find(Boolean)));
  assert.equal(calls, 1);
  assert.equal(await gate.consume("approval", owner), undefined);
  assert.equal(gate.register("approval", draft), false);
  assert.equal(gate.cancel("approval", owner), false);
});

test("a changed destination, revision, Run, attempt or CI invalidates the approval permanently", async () => {
  const other = "d".repeat(40);
  const changed: Current[] = [
    { ...live, headSha: other },
    ...[{ repoId: 43 }, { repo: "other/example" }, { branch: "main" }, { baseSha: other }]
      .map(patch => ({ ...live, target: { ...target, ...patch } })),
    ...[{ ownerId: "other" }, { taskId: "other" }, { runId: "other" }, { attempt: 2 }, { sha: other },
      { baseSha: other }, { state: "cancelled" as const }, { state: "running" as const }]
      .map(patch => ({ ...live, run: { ...live.run, ...patch } })),
    ...[{ runId: "202" }, { jobId: "302" }, { sha: other }, { workflowSha: other },
      { conclusion: "skipped" }, { exit: 1 }, { exit: null }, { tests: 0, passed: 0 },
      { tests: 3, passed: 3 }, { passed: 1 }]
      .map(patch => ({ ...live, ci: { ...live.ci, ...patch } })),
  ];
  for (const change of changed) {
    let now = change;
    const gate = draftApprovals({ ...checks, current: async () => now });
    gate.register("approval", draft);
    assert.equal(await gate.consume("approval", owner), undefined);
    now = live;
    assert.equal(await gate.consume("approval", owner), undefined);
    assert.ok(gate.register("renewed", draft));
    assert.deepEqual(await gate.consume("renewed", owner), draft);
  }
});

test("no authority on lookup failure, missing data or revoked write permission", async () => {
  const fail = async () => { throw Error("private failure"); };
  for (const patch of [{ current: fail }, { current: async () => undefined },
    { canWrite: fail }, { canWrite: async () => false }]) {
    const gate = draftApprovals({ ...checks, ...patch });
    assert.ok(gate.register("approval", draft));
    assert.equal(await gate.consume("approval", owner), undefined);
    assert.equal(gate.register("approval", draft), false);
  }
});

test("cancellation wins before or during either lookup, including a late success", async () => {
  for (const stage of ["before", "current", "write"]) {
    const pending = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const wait = async (step: string) => {
      if (stage === step) { entered.resolve(); await pending.promise; }
    };
    const gate = draftApprovals({
      current: async () => { await wait("current"); return live; },
      canWrite: async () => { await wait("write"); return true; },
    });
    assert.ok(gate.register("approval", draft));
    const first = stage === "before" ? undefined : gate.consume("approval", owner);
    if (first) await entered.promise;
    assert.equal(gate.cancel("approval", owner), true);
    assert.equal(gate.register("approval", draft), false);
    pending.resolve();
    assert.equal(await first, undefined);
    assert.equal(await gate.consume("approval", owner), undefined);
  }
});

test("incomplete approvals, baseline attempts and ambiguous refs are rejected", () => {
  const gate = draftApprovals(checks);
  for (const patch of [{ ownerId: "" }, { runId: "" }, { attempt: 0 }, { attempt: 3 }, { repoId: 0 },
    { repo: "iris/../example" }, { branch: "release/../main" }, { branch: "a.lock" }, { branch: "main\n" },
    { baseSha: "a".repeat(7) }, { sha: target.baseSha }, { sha: "0".repeat(40) }, { ciJobId: "" },
    { workflowSha: "" }, { tests: 0 }]) {
    assert.equal(gate.register("approval", { ...draft, ...patch }), false);
  }
  assert.equal(gate.register("", draft), false);
  assert.equal(gate.register("approval", draft), true);
});

test("a moving branch or replacement CI while checking permissions requires a fresh approval", async () => {
  for (const next of [
    { ...live, headSha: "e".repeat(40) },
    { ...live, ci: { ...live.ci, runId: "203" } },
  ]) {
    let state = live;
    const gate = draftApprovals({
      current: async () => structuredClone(state),
      canWrite: async () => { state = next; return true; },
    });
    assert.ok(gate.register("approval", draft));
    assert.equal(await gate.consume("approval", owner), undefined);
    state = live;
    assert.equal(await gate.consume("approval", owner), undefined);
  }
});
