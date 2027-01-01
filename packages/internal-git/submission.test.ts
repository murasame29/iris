import assert from "node:assert/strict";
import { test } from "node:test";
import { draftApprovals, type Checks, type Current, type Draft } from "./draft.ts";
import { submissions, type Transport } from "./submission.ts";

const approved: Draft = {
  ownerId: "user-1", taskId: "task-a", runId: "run-a", attempt: 1, sha: "b".repeat(40),
  repoId: 17, repo: "iris/example", branch: "release/1.x", baseSha: "a".repeat(40),
  ciRunId: "ci-2", ciJobId: "job-2", workflowSha: "f".repeat(40), tests: 2,
};
const { ownerId, taskId, runId, attempt, sha, repoId, repo, branch, baseSha, workflowSha, tests } = approved;

function setup() {
  const events: string[] = [];
  const current: Current = {
    run: { ownerId, taskId, runId, attempt, sha, baseSha, state: "succeeded" },
    target: { repoId, repo, branch, baseSha }, headSha: sha,
    ci: { sha, runId: "ci-2", jobId: "job-2", workflowSha, conclusion: "success", tests, passed: tests, exit: 0 },
  };
  const checks: Checks = {
    async current() { events.push("current"); return current; },
    async canWrite() { events.push("permission"); return true; },
  };
  const gate = draftApprovals(checks);
  assert.ok(gate.register("approval", approved));
  const remote = new Map<string, string>();
  const transport: Transport = {
    async createBranch(request) {
      events.push("branch");
      if (remote.has(request.head)) return "exists";
      remote.set(request.head, request.headSha);
      return { ...request, created: true };
    },
    async readRefs(request) {
      events.push("refs");
      return { ...request, headSha: remote.get(request.head) ?? "" };
    },
    async createDraft(request) {
      events.push("draft");
      return { ...request, number: 7 };
    },
  };
  const stop = new AbortController();
  const api = submissions({ consume: gate.consume, checks, transport });
  const submit = (actor = ownerId, id = "approval", signal = stop.signal) => api.submit(id, actor, signal);
  return { gate, checks, current, transport, events, remote, stop, submit };
}

test("only one caller can create a new dedicated ref and then an exact Draft PR as the owner", async t => {
  const { events, transport, submit, remote, gate } = setup();
  const create = t.mock.method(transport, "createBranch");
  const open = t.mock.method(transport, "createDraft");
  assert.deepEqual(await submit("other"), { status: "denied" });
  assert.deepEqual(await submit(ownerId, "missing"), { status: "denied" });
  assert.deepEqual(events, []);
  const results = await Promise.all(Array.from({ length: 8 }, () => submit()));
  assert.equal(results.filter(r => r.status === "denied").length, 7);
  const result = results.find(r => r.status === "created");
  assert.ok(result);
  assert.match(result.head, /^iris\/[0-9a-f]{64}$/);
  assert.equal(result.number, 7);
  assert.deepEqual(events, ["current", "permission", "current", "branch", "permission", "refs", "current", "draft"]);
  const refs = { actorId: ownerId, repoId, repo, base: branch, baseSha, head: result.head, headSha: sha };
  assert.deepEqual(create.mock.calls[0].arguments[0], { ...refs, onlyIfAbsent: true });
  assert.deepEqual(open.mock.calls[0].arguments[0], { ...refs, draft: true });
  assert.ok(Object.isFrozen(create.mock.calls[0].arguments[0]) && Object.isFrozen(open.mock.calls[0].arguments[0]));

  // Even a new approval for the same attempt must not take over an existing ref.
  remote.set(result.head, "e".repeat(40));
  assert.ok(gate.register("new", approved));
  assert.deepEqual(await submit(ownerId, "new"), { status: "branch_exists", head: result.head });
  assert.equal(remote.get(result.head), "e".repeat(40));
  assert.equal(open.mock.callCount(), 1);
});

test("revoked approval, a stopped request and a foreign approval cannot start publication", async () => {
  const { gate, submit, stop, transport, checks, events } = setup();
  assert.ok(gate.cancel("approval", ownerId));
  assert.deepEqual(await submit(), { status: "denied" });
  const foreign = submissions({ consume: async () => approved, transport, checks });
  assert.deepEqual(await foreign.submit("approval", "other", stop.signal), { status: "denied" });
  const delayed = Promise.withResolvers<Draft>();
  const waiting = submissions({ consume: () => delayed.promise, transport, checks });
  const pending = waiting.submit("approval", ownerId, stop.signal);
  stop.abort();
  assert.deepEqual(await pending, { status: "cancelled" });
  delayed.resolve(approved);
  assert.deepEqual(await submit(), { status: "cancelled" });
  assert.deepEqual(events, []);
});

test("the branch remains the only confirmed write if the post-push evidence changes or is unavailable", async () => {
  const changed = "d".repeat(40);
  for (const vary of [
    (c: Current) => { c.run.ownerId = "other"; }, (c: Current) => { c.run.attempt = 2; },
    (c: Current) => { c.target.repoId++; }, (c: Current) => { c.target.branch = "main"; },
    (c: Current) => { c.target.baseSha = changed; }, (c: Current) => { c.headSha = changed; },
    (c: Current) => { c.ci.sha = changed; }, (c: Current) => { c.ci.jobId = "other"; },
    (c: Current) => { c.ci.conclusion = "failure"; }, (c: Current) => { c.ci.passed = 1; },
    (_: Current, checks: Checks) => { checks.canWrite = async () => false; },
    (_: Current, checks: Checks) => { checks.current = async () => { throw Error("private"); }; },
    (_: Current, _checks: Checks, t: Transport) => { t.readRefs = async refs => ({ ...refs, headSha: changed }); },
  ]) {
    const { current, checks, transport, remote, events, submit } = setup();
    const create = transport.createBranch;
    transport.createBranch = async (request, signal) => {
      const receipt = await create(request, signal);
      vary(current, checks, transport);
      return receipt;
    };
    assert.equal((await submit()).status, "branch_only");
    assert.equal(remote.size, 1);
    assert.ok(!events.includes("draft"));
    assert.equal((await submit()).status, "denied");
  }
});

test("an unconfirmed write is never retried or reported as a successful submission", async () => {
  for (const stage of ["branch", "draft"] as const) for (const error of [true, false]) {
    const { transport, submit, events } = setup();
    const fail = () => { if (error) throw Error("dummy-secret"); };
    if (stage === "branch") transport.createBranch = async request => {
      events.push(stage); fail();
      return { ...request, actorId: "other", created: true };
    };
    else transport.createDraft = async request => {
      events.push(stage); fail();
      return { ...request, baseSha: "c".repeat(40), number: 7 };
    };
    const result = await submit();
    assert.equal(result.status, stage + "_unknown");
    assert.doesNotMatch(JSON.stringify(result), /dummy-secret/);
    assert.equal((await submit()).status, "denied");
    assert.equal(events.filter(e => e === stage).length, 1);
    if (stage === "branch") assert.ok(!events.includes("draft"));
  }
});

test("abort during any remote step stops the sequence even if its response arrives later", async () => {
  for (const [stage, expected] of [["createBranch", "branch_unknown"], ["readRefs", "branch_only"],
    ["createDraft", "draft_unknown"]] as const) {
    const { transport, stop, submit, events } = setup();
    const entered = Promise.withResolvers<AbortSignal>();
    const delayed = Promise.withResolvers<never>();
    transport[stage] = async (_request: unknown, signal: AbortSignal) => {
      entered.resolve(signal);
      return delayed.promise;
    };
    const result = submit();
    const signal = await entered.promise;
    stop.abort();
    assert.ok(signal.aborted);
    assert.equal((await result).status, expected);
    delayed.reject(Error("late private response"));
    assert.equal((await submit(ownerId, "approval", new AbortController().signal)).status, "denied");
    assert.ok(!events.includes("draft"));
  }
});

test("matching refs without confirmation of new branch creation never authorize a PR", async () => {
  const { transport, submit, events } = setup();
  transport.createBranch = async request => ({ ...request, created: false as unknown as true });
  assert.equal((await submit()).status, "branch_unknown");
  assert.ok(!events.includes("draft"));
});
