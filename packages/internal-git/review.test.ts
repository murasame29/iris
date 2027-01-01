import assert from "node:assert/strict";
import { test } from "node:test";
import { withTestDatabase } from "../tasks/test-database.ts";
import { taskStore } from "../tasks/store.ts";
import { isReview, reviewStore, type Review } from "./review.ts";
import { createWorkspace } from "./workspace.ts";

const ref = { ownerId: "owner", taskId: "task", runId: "run" };
const sha = "a".repeat(40);
const sample: Review = {
  ...ref, attempt: 1, baseSha: "b".repeat(40), sha,
  patch: "diff --git a/add.js b/add.js\n@@ -1 +1 @@\n- a\n+ b\n",
  ci: { runId: "ci", jobId: "job", sha, workflowSha: "c".repeat(40),
    tests: 2, passed: 2, exit: 0, conclusion: "success" },
};

test("only bounded textual evidence for a fully passing repair can be stored", () => {
  assert.equal(isReview(sample), true);
  for (const value of [null, {}, [], { ...sample, attempt: 0 }, { ...sample, attempt: 3 },
    { ...sample, ownerId: "" }, { ...sample, baseSha: sha }, { ...sample, sha: "0".repeat(40) },
    ...["", "private\n", sample.patch + "\0\n", sample.patch + "\uD800\n", sample.patch + "あ".repeat(100000) + "\n"]
      .map(patch => ({ ...sample, patch }))]) assert.equal(isReview(value), false);
  for (const fields of [{ sha: sample.baseSha }, { runId: "" }, { jobId: "x/y" }, { workflowSha: "bad" },
    { tests: 0, passed: 0 }, { tests: 1.5, passed: 1.5 }, { passed: 1 }, { exit: 1 }, { conclusion: "skipped" }]) {
    assert.equal(isReview({ ...sample, ci: { ...sample.ci, ...fields } }), false);
  }
});

test("fresh connections can restore exactly one verified revision after Git workspace removal", {
  skip: !process.env.IRIS_TEST_DATABASE_URL && "set IRIS_TEST_DATABASE_URL",
}, async () => {
  await withTestDatabase(async (pool, connect) => {
    const workspace = createWorkspace();
    const store = taskStore(pool);
    const reviews = reviewStore(pool);
    const next = connect();
    try {
      const { baseSha } = workspace;
      const fixed = workspace.commit(baseSha, "export function add(a, b) {\n  return a + b;\n}\n");
      const { patch } = workspace.review(fixed);
      const base = { ...ref, attempt: 0, sha: baseSha };
      const change = { ...ref, attempt: 1, sha: fixed };
      const record = { ...change, baseSha, patch, ci: { ...sample.ci, sha: fixed } };
      assert.ok(await store.createTask(ref.ownerId, ref.taskId));
      assert.ok(await store.createRun(ref, baseSha));
      assert.ok(await store.claim(base));
      assert.ok(await store.retry(base));
      assert.ok(await store.claim(change));
      await assert.rejects(reviews.record(record), { code: "23503" });
      assert.ok(await store.finish(change, "succeeded"));
      for (const fields of [{ ownerId: "other" }, { baseSha: "a".repeat(40) }, { attempt: 2 }]) {
        await assert.rejects(reviews.record({ ...record, ...fields }), { code: "23503" });
      }
      const outcomes = await Promise.all([reviews.record(record), reviewStore(next).record(record)]);
      assert.equal(outcomes.filter(Boolean).length, 1);
      assert.equal(await reviews.record({ ...record, patch: sample.patch }), false);
      workspace.close();
      const fresh = connect();
      try {
        const { read } = reviewStore(fresh);
        assert.deepEqual(await read(ref), record);
        for (const key of ["ownerId", "taskId", "runId"]) assert.equal(await read({ ...ref, [key]: "other" }), undefined);
      } finally { await fresh.end(); }
    } finally {
      workspace.close();
      await next.end();
    }
  });
});
