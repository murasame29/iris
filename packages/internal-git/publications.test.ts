import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Pool } from "pg";
import { taskStore } from "../tasks/store.ts";
import { withTestDatabase } from "../tasks/test-database.ts";
import type { Draft } from "./draft.ts";
import { persistentApprovals } from "./persistent.ts";
import { publicationStore } from "./publications.ts";
import { reviewStore } from "./review.ts";
import { approvedRefs, type Submission } from "./submission.ts";

const integration = { skip: !process.env.IRIS_TEST_DATABASE_URL && "set IRIS_TEST_DATABASE_URL" };
const ref = { ownerId: "42", taskId: "task-1", runId: "run-1" };
const target = { repoId: 4_500_000_000, repo: "lab/example", branch: "main", baseSha: "a".repeat(40) };
const final = { ...ref, attempt: 1, sha: "b".repeat(40) };
const ci = { sha: final.sha, runId: randomUUID(), jobId: "job-1", workflowSha: "c".repeat(40),
  tests: 2, passed: 2, exit: 0, conclusion: "success" } as const;
const draft: Draft = { ...final, ...target, ciRunId: ci.runId, ciJobId: ci.jobId, workflowSha: ci.workflowSha, tests: ci.tests };
const id = "publish-" + draft.runId;
const { head } = approvedRefs(draft);
const created = { status: "created", head, number: 12 } as const;

async function setup(pool: Pool) {
  const store = taskStore(pool);
  const base = { ...ref, sha: target.baseSha, attempt: 0 };
  assert.ok(await store.createTask(ref.ownerId, ref.taskId));
  assert.ok(await store.createRun(ref, base.sha));
  assert.ok(await store.claim(base));
  assert.ok(await store.propose(base, () => true));
  assert.ok(await store.claim(final));
  assert.ok(await store.finish(final, "succeeded"));
  assert.ok(await reviewStore(pool).record({ ...final, baseSha: base.sha, ci, patch: "diff --git a/a.js b/a.js\n" }));
  await pool.query(`INSERT INTO iris_live_inputs (run_id,task_id,base_sha,repo_id,repo,branch,path)
                    VALUES ($1,$2,$3,$4,$5,$6,'a.js')`,
    [ref.runId, ref.taskId, base.sha, target.repoId, target.repo, target.branch]);
  await pool.query(`INSERT INTO iris_sandbox_runs
    (run_id,input_sha,sha,baseline_uid,editor_uid,ci_run_id,workflow_sha,tests,before_passed)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0)`,
    [ref.runId, base.sha, final.sha, randomUUID(), randomUUID(), ci.runId, ci.workflowSha, ci.tests]);
  const gate = persistentApprovals(pool, {
    canWrite: async () => true,
    current: async () => ({ target, ci, headSha: final.sha, run: { ...final, baseSha: base.sha, state: "succeeded" } }),
  });
  assert.ok(await gate.register(id, draft));
  return gate;
}

test("untrusted results and extra diagnostic fields never reach PostgreSQL", async () => {
  let queries = 0;
  const journal = publicationStore({ query: async () => { queries++; return { rowCount: 1 }; } } as unknown as Pool);
  for (const value of [
    { ...created, number: 0 }, { ...created, number: 1.5 }, { ...created, number: Number.MAX_SAFE_INTEGER + 1 },
    { ...created, head: "iris/" + "d".repeat(64) }, { ...created, message: "private" },
    { status: "pending", head }, { status: "unknown", head }, { status: "denied", head }, { status: "branch_only" },
  ]) assert.equal(await journal.finish(draft, value as Submission), false);
  assert.equal(await journal.reserve({ ...draft, sha: draft.baseSha }), false);
  assert.equal(queries, 0);
});

test("only a consumed publication approval bound to the latest saved review and source can reserve", integration, async () => {
  await withTestDatabase(async pool => {
    const gate = await setup(pool);
    const journal = publicationStore(pool);
    assert.ok(await gate.register(ref.runId, draft));
    assert.ok(await gate.consume(ref.runId, ref.ownerId));
    assert.equal(await journal.reserve(draft), false);
    assert.ok(await gate.consume(id, ref.ownerId));
    assert.equal(await journal.finish(draft, created), false);
    await pool.query("UPDATE iris_live_inputs SET branch = 'other'");
    assert.equal(await journal.reserve(draft), false);
    await pool.query("UPDATE iris_live_inputs SET branch = 'main'");
    await pool.query("UPDATE iris_reviews SET ci_job_id = 'other'");
    assert.equal(await journal.reserve(draft), false);
    await pool.query("UPDATE iris_reviews SET ci_job_id = 'job-1'");
    assert.ok(await taskStore(pool).createRun({ ...ref, runId: "newer" }, target.baseSha));
    assert.equal(await journal.reserve(draft), false);
    assert.equal(await journal.read(draft), undefined);
  });
});

test("a different file, stale Sandbox input or missing proof cannot authorize publication", integration, async () => {
  await withTestDatabase(async pool => {
    assert.ok(await (await setup(pool)).consume(id, ref.ownerId));
    const journal = publicationStore(pool);
    await pool.query("UPDATE iris_live_inputs SET path = 'other.js'");
    assert.equal(await journal.reserve(draft), false);
    await pool.query("UPDATE iris_live_inputs SET path = 'a.js'");
    await pool.query("UPDATE iris_sandbox_runs SET input_sha = repeat('d',40)");
    assert.equal(await journal.reserve(draft), false);
    await pool.query("DELETE FROM iris_sandbox_runs");
    assert.equal(await journal.reserve(draft), false);
    assert.equal((await pool.query("SELECT FROM iris_publications")).rowCount, 0);
  });
});

test("only one connection can reserve or finish, and a lost response survives reconnect without replay", integration, async () => {
  await withTestDatabase(async (pool, connect) => {
    assert.ok(await (await setup(pool)).consume(id, ref.ownerId));
    const journal = publicationStore(pool);
    const changes = [{ ownerId: "77" }, { taskId: "other" }, { runId: "other" }, { attempt: 2 }, { sha: "f".repeat(40) },
      { baseSha: "e".repeat(40) }, { repoId: 7 }, { repo: "fork/example" }, { branch: "dev" }, { ciRunId: "ci-2" },
      { ciJobId: "job-2" }, { workflowSha: "d".repeat(40) }, { tests: 1 }];
    for (const change of changes) assert.equal(await journal.reserve({ ...draft, ...change }), false);
    const other = connect();
    try {
      const won = await Promise.all([journal.reserve(draft), publicationStore(other).reserve(draft)]);
      assert.equal(won.filter(Boolean).length, 1);
    } finally { await other.end(); }
    const fresh = connect();
    try {
      const next = publicationStore(fresh);
      assert.deepEqual(await next.read(draft), { status: "pending", head });
      assert.equal(await next.reserve(draft), false);
      for (const change of changes) {
        const foreign = { ...draft, ...change };
        assert.equal(await next.read(foreign), undefined);
        assert.equal(await next.finish(foreign, { status: "denied" }), false);
      }
      const lost = { status: "draft_unknown", head } as const;
      const [a, b] = await Promise.all([journal.finish(draft, created), next.finish(draft, lost)]);
      assert.notEqual(a, b);
      assert.equal(await next.reserve(draft), false);
      assert.equal(await journal.finish(draft, { status: "cancelled" }), false);
      assert.deepEqual(await next.read(draft), a ? created : lost);
    } finally { await fresh.end(); }
  });
});
