import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Pool } from "pg";
import { publicationStore } from "../../packages/internal-git/publications.ts";
import { approvedRefs } from "../../packages/internal-git/submission.ts";
import { reviewStore } from "../../packages/internal-git/review.ts";
import type { Repository } from "../../packages/repositories/github.ts";
import { taskStore } from "../../packages/tasks/store.ts";
import { withTestDatabase } from "../../packages/tasks/test-database.ts";
import { history } from "./history.ts";

const integration = { skip: !process.env.IRIS_TEST_DATABASE_URL && "set IRIS_TEST_DATABASE_URL" };
const repo: Repository = { ownerId: "42", id: 7, name: "murasame29/iris", branch: "main", sha: "a".repeat(40), canPush: true };
const path = "fixtures/add/add.js";
const patch = "diff --git a/" + path + " b/" + path + "\n@@ -1 +1 @@\n-return a - b;\n+return a + b;\n";
type Prior = { runId: string; taskId: string; sha: string };

async function save(pool: Pool, n: number, parent?: Prior, target = repo) {
  const store = taskStore(pool);
  const ref = { ownerId: target.ownerId, taskId: parent?.taskId ?? "task-" + n, runId: "run-" + String(n).padStart(3, "0") };
  const baseSha = target.sha, sha = n.toString(16).padStart(40, "0");
  const instruction = parent ? "追加の確認" : "  加算の\n修正  ";
  if (!parent) assert.ok(await store.createTask(ref.ownerId, ref.taskId));
  assert.ok(await store.createRun(ref, baseSha, { harness: "ollama", instruction }));
  await pool.query(
    `INSERT INTO iris_live_inputs (run_id,task_id,base_sha,repo_id,repo,branch,path,parent_run_id,parent_sha)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [ref.runId, ref.taskId, baseSha, target.id, target.name, target.branch, path, parent?.runId, parent?.sha]);
  const base = { ...ref, attempt: 0, sha: baseSha }, final = { ...ref, attempt: 1, sha };
  assert.ok(await store.claim(base));
  assert.ok(await store.propose(base, () => true));
  assert.ok(await store.claim(final));
  assert.ok(await store.finish(final, "succeeded"));
  const before = randomUUID(), after = randomUUID(), jobId = randomUUID(), workflowSha = "d".repeat(40);
  assert.ok(await reviewStore(pool).record({ ...final, patch, baseSha, ci: {
    sha, runId: after, jobId, workflowSha, tests: 4, passed: 4, conclusion: "success", exit: 0,
  } }));
  await pool.query(
    `INSERT INTO iris_sandbox_runs (run_id,input_sha,sha,baseline_uid,editor_uid,ci_run_id,workflow_sha,tests,before_passed)
     VALUES ($1,$2,$3,$4,$5,$6,$7,4,$8)`,
    [ref.runId, parent?.sha ?? baseSha, sha, before, randomUUID(), after, workflowSha, parent ? 4 : 2]);
  const draft = { ...final, baseSha, repoId: target.id, repo: target.name, branch: target.branch,
    ciRunId: after, ciJobId: jobId, workflowSha, tests: 4 };
  return { ...ref, sha, before, after, draft };
}

test("empty or mixed-owner catalogs do not issue a history query", async () => {
  const pool = { query: () => assert.fail("unexpected database access") } as unknown as Pool;
  assert.deepEqual(await history(pool, []), []);
  assert.deepEqual(await history(pool, [repo, { ...repo, ownerId: "other" }]), []);
});

test("a fresh read-only connection restores verified checks, continuation and only a matching consumed approval", integration, async () => {
  await withTestDatabase(async (pool, connect) => {
    const first = await save(pool, 1), next = await save(pool, 2, first);
    const store = taskStore(pool);
    const failed = { ownerId: repo.ownerId, taskId: first.taskId, runId: "failed" };
    assert.ok(await store.createRun(failed, repo.sha, { harness: "ollama", instruction: "Do not display" }));
    await pool.query(
      `INSERT INTO iris_live_inputs (run_id,task_id,base_sha,repo_id,repo,branch,path)
       SELECT $1,task_id,base_sha,repo_id,repo,branch,path FROM iris_live_inputs WHERE run_id = $2`, [failed.runId, first.runId]);
    const attempt = { ...failed, attempt: 0, sha: repo.sha };
    assert.ok(await store.claim(attempt));
    assert.ok(await store.finish(attempt, "failed"));
    await pool.query(
      `INSERT INTO iris_draft_approvals
       (id,owner_id,task_id,run_id,attempt,base_sha,sha,repo_id,repo,branch,ci_run_id,ci_job_id,workflow_sha,tests)
       SELECT v.run_id,v.owner_id,v.task_id,v.run_id,v.attempt,v.base_sha,v.sha,i.repo_id,i.repo,i.branch,
              v.ci_run_id,v.ci_job_id,v.workflow_sha,v.tests
       FROM iris_reviews v JOIN iris_live_inputs i USING (run_id)`);
    await pool.query("UPDATE iris_draft_approvals SET state = 'consumed', ci_job_id = 'other-job' WHERE id = $1", [first.runId]);
    assert.deepEqual((await history(pool, [repo])).map(run => run.approved), [false, false]);
    await pool.query("UPDATE iris_draft_approvals SET state = 'consumed' WHERE id = $1", [next.runId]);
    const reader = connect();
    try {
      await reader.query("SET default_transaction_read_only = on");
      const runs = await history(reader, [{ ...repo, canPush: false }]);
      assert.deepEqual(runs.map(r => r.id), [next.runId, first.runId]);
      const [continued, original] = runs;
      assert.ok("archived" in continued && continued.archived === true);
      assert.equal(continued.readOnly, true);
      assert.equal(continued.runtime, "flowers");
      assert.equal(continued.approved, true);
      assert.equal(original.approved, false);
      assert.equal(original.continuedFrom, undefined);
      assert.equal(continued.continuedFrom, first.sha);
      assert.equal(continued.baseSha, repo.sha);
      assert.equal(continued.headSha, next.sha);
      assert.equal(continued.state, "succeeded");
      assert.equal(continued.title, "加算の 修正");
      assert.equal(continued.instruction, "追加の確認");
      assert.equal(continued.patch, patch);
      assert.ok(continued.endedAt! >= continued.startedAt);
      assert.deepEqual(continued.repository, { id: repo.id, name: repo.name, branch: repo.branch, path });
      assert.deepEqual(original.checks[0], { sha: repo.sha, runId: first.before, tests: 4, passed: 2, attempt: 0, success: false });
      assert.deepEqual(continued.checks, [
        { sha: first.sha, runId: next.before, tests: 4, passed: 4, attempt: 0, success: true },
        { sha: next.sha, runId: next.after, tests: 4, passed: 4, attempt: 1, success: true },
      ]);
    } finally { await reader.end(); }
    for (const changed of [{ ownerId: "other" }, { id: 9 }, { name: "other/iris" }, { branch: "dev" }, { sha: "f".repeat(40) }]) {
      assert.deepEqual(await history(pool, [{ ...repo, ...changed }]), []);
    }
    await pool.query("UPDATE iris_sandbox_runs SET input_sha = $1 WHERE run_id = $2", [repo.sha, next.runId]);
    await pool.query("DELETE FROM iris_sandbox_runs WHERE run_id = $1", [first.runId]);
    assert.deepEqual(await history(pool, [repo]), []);
  });
});

test("the limit counts the newest twenty eligible Runs only", integration, async () => {
  await withTestDatabase(async pool => {
    const ids = [];
    for (let n = 1; n <= 21; n++) ids.unshift((await save(pool, n)).runId);
    await save(pool, 22, undefined, { ...repo, ownerId: "99" });
    await save(pool, 23, undefined, { ...repo, id: 8, name: "lab/other" });
    assert.deepEqual((await history(pool, [repo])).map(r => r.id), ids.slice(0, 20));
  });
});

test("interrupted publication remains visible without granting local approval or retry", integration, async () => {
  await withTestDatabase(async (pool, connect) => {
    const { draft } = await save(pool, 1);
    const { head } = approvedRefs(draft);
    await pool.query(
      `INSERT INTO iris_draft_approvals
       (id,owner_id,task_id,run_id,attempt,base_sha,sha,repo_id,repo,branch,ci_run_id,ci_job_id,workflow_sha,tests,state)
       SELECT 'publish-' || v.run_id,v.owner_id,v.task_id,v.run_id,v.attempt,v.base_sha,v.sha,i.repo_id,i.repo,i.branch,
              v.ci_run_id,v.ci_job_id,v.workflow_sha,v.tests,'consumed'
       FROM iris_reviews v JOIN iris_live_inputs i USING (run_id)`);
    assert.ok(await publicationStore(pool).reserve(draft));
    const reader = connect();
    try {
      const [archived] = await history(reader, [repo]);
      assert.deepEqual(archived.publication, { status: "pending", head });
      assert.ok(archived.readOnly && archived.archived && !archived.approved);
      assert.equal(await publicationStore(reader).reserve(draft), false);
      const created = { status: "created", head, number: 99 } as const;
      assert.ok(await publicationStore(pool).finish(draft, created));
      const [finished] = await history(reader, [repo]);
      assert.deepEqual(finished.publication, created);
      assert.equal(finished.approved, false);
      assert.deepEqual(await history(reader, [{ ...repo, ownerId: "99" }]), []);
      await pool.query("UPDATE iris_publications SET head = 'iris/' || repeat('0', 64)");
      assert.equal((await history(reader, [repo]))[0].publication, undefined);
    } finally { await reader.end(); }
  });
});
