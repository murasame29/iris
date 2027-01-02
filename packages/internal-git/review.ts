import type { Pool, PoolClient } from "pg";
import type { Attempt, RunRef } from "../tasks/store.ts";
import { validId } from "./draft.ts";

export type Review = Attempt & {
  baseSha: string;
  patch: string;
  ci: {
    sha: string; runId: string; jobId: string; workflowSha: string;
    tests: number; passed: number; exit: 0; conclusion: "success";
  };
};

const commit = (s: unknown) => typeof s === "string" && /^[a-f0-9]{40}$/.test(s) && !/^0+$/.test(s);

// Transport validation only. The manager must derive the patch from verified Git objects.
export function isReview(value: unknown): value is Review {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { ownerId, taskId, runId, attempt, sha, baseSha, patch, ci } = value as Review;
  return [ownerId, taskId, runId].every(validId) && (attempt === 1 || attempt === 2)
    && commit(sha) && commit(baseSha) && sha !== baseSha && typeof patch === "string"
    && patch.startsWith("diff --git ") && patch.endsWith("\n") && patch.isWellFormed()
    && !patch.includes("\0") && Buffer.byteLength(patch) <= 256 * 1024
    && !!ci && typeof ci === "object" && !Array.isArray(ci) && ci.sha === sha
    && validId(ci.runId) && validId(ci.jobId) && commit(ci.workflowSha)
    && ci.conclusion === "success" && ci.exit === 0 && Number.isSafeInteger(ci.tests)
    && ci.tests > 0 && ci.passed === ci.tests;
}

export function reviewStore(pool: Pool | PoolClient) {
  async function record(input: Review) {
    if (!isReview(input)) return false;
    const { ownerId, taskId, runId, attempt, sha, baseSha, patch, ci } = input;
    // One immutable review per successful Run. Neither raw logs nor instructions are copied.
    const result = await pool.query(
      `INSERT INTO iris_reviews
       (owner_id, task_id, run_id, attempt, sha, base_sha, patch, ci_run_id, ci_job_id, workflow_sha, tests)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
      [ownerId, taskId, runId, attempt, sha, baseSha, patch, ci.runId, ci.jobId, ci.workflowSha, ci.tests]);
    return result.rowCount === 1;
  }

  async function read({ ownerId, taskId, runId }: RunRef): Promise<Review | undefined> {
    if (![ownerId, taskId, runId].every(validId)) return;
    const { rows } = await pool.query(
      `SELECT attempt, sha, base_sha, patch, ci_run_id, ci_job_id, workflow_sha, tests::float8 AS tests
       FROM iris_reviews WHERE owner_id = $1 AND task_id = $2 AND run_id = $3`, [ownerId, taskId, runId]);
    const row = rows[0];
    if (!row) return;
    const value = {
      ownerId, taskId, runId, attempt: row.attempt, sha: row.sha, baseSha: row.base_sha, patch: row.patch,
      ci: { sha: row.sha, runId: row.ci_run_id, jobId: row.ci_job_id, workflowSha: row.workflow_sha,
        tests: row.tests, passed: row.tests, exit: 0, conclusion: "success" },
    };
    if (isReview(value)) return value;
  }
  return { record, read };
}
