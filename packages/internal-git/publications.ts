import { isDeepStrictEqual } from "node:util";
import type { Pool } from "pg";
import { snapshot, type Draft } from "./draft.ts";
import { approvedRefs, type Submission } from "./submission.ts";

export type Publication = Submission | { status: "pending"; head: string };
export type PublicationRow = { status: string | null; head: string | null; pull_number: number | null };

// Select the dedicated, consumed approval only for the exact reviewed file and Sandbox evidence.
const verified = `WITH verified AS (
  SELECT a.id, a.run_id FROM iris_draft_approvals a
  JOIN iris_reviews v ON (v.run_id, v.task_id, v.owner_id, v.attempt, v.base_sha, v.sha,
                          v.ci_run_id, v.ci_job_id, v.workflow_sha, v.tests)
                       = (a.run_id, a.task_id, a.owner_id, a.attempt, a.base_sha, a.sha,
                          a.ci_run_id, a.ci_job_id, a.workflow_sha, a.tests)
  JOIN iris_live_inputs i ON (i.run_id, i.task_id, i.base_sha, i.repo_id, i.repo, i.branch)
                           = (a.run_id, a.task_id, a.base_sha, a.repo_id, a.repo, a.branch)
  JOIN iris_sandbox_runs s ON (s.run_id, s.input_sha, s.sha, s.ci_run_id, s.workflow_sha, s.tests)
                            = (v.run_id, coalesce(i.parent_sha, i.base_sha), v.sha, v.ci_run_id, v.workflow_sha, v.tests)
  WHERE a.id = 'publish-' || a.run_id AND a.state = 'consumed'
    AND starts_with(v.patch, 'diff --git a/' || i.path || ' b/' || i.path || chr(10))
    AND (a.run_id, a.task_id, a.owner_id, a.attempt, a.base_sha, a.sha, a.repo_id, a.repo, a.branch,
         a.ci_run_id, a.ci_job_id, a.workflow_sha, a.tests) = ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
) `;

function binding(input: Draft) {
  const d = snapshot(input);
  if (!d) throw Error();
  const { head } = approvedRefs(d);
  return { head, params: [d.runId, d.taskId, d.ownerId, d.attempt, d.baseSha, d.sha, d.repoId,
    d.repo, d.branch, d.ciRunId, d.ciJobId, d.workflowSha, d.tests, head] };
}

// Apply the same strict projection to manager results, individual reads and archived history.
export function publicationResult(expected: string, row: PublicationRow): Publication | undefined {
  const { status, head, pull_number: number } = row;
  if (head !== expected) return;
  if (status === "created") {
    if (number !== null && Number.isSafeInteger(number) && number > 0) return { status, head, number };
    return;
  }
  if (number !== null) return;
  if (status === "denied" || status === "cancelled") return { status };
  if (status === "pending" || status === "branch_exists" || status === "branch_unknown"
      || status === "branch_only" || status === "draft_unknown") return { status, head };
}

export function publicationStore(pool: Pool) {
  async function reserve(draft: Draft): Promise<boolean> {
    try {
      const { params } = binding(draft);
      // Commit before the caller starts any external write. Never reclaim a previous reservation.
      const result = await pool.query(verified + `
        INSERT INTO iris_publications (run_id, approval_id, head)
        SELECT a.run_id, a.id, $14 FROM verified a JOIN iris_runs r ON r.id = a.run_id
        WHERE NOT EXISTS (SELECT FROM iris_runs newer WHERE newer.task_id = r.task_id
                          AND newer.id <> r.id AND newer.created_at >= r.created_at)
        ON CONFLICT (run_id) DO NOTHING`, params);
      return result.rowCount === 1;
    } catch { return false; }
  }

  async function finish(draft: Draft, result: Submission): Promise<boolean> {
    try {
      const { head, params } = binding(draft);
      const value = publicationResult(head, { status: result.status, head: "head" in result ? result.head : head,
        pull_number: result.status === "created" ? result.number : null });
      if (!value || value.status === "pending" || !isDeepStrictEqual(value, result)) return false;
      const updated = await pool.query(verified + `
        UPDATE iris_publications p SET status = $15, pull_number = $16, finished_at = clock_timestamp()
        FROM verified a WHERE p.run_id = a.run_id AND p.head = $14 AND p.status = 'pending'`,
      [...params, value.status, value.status === "created" ? value.number : null]);
      return updated.rowCount === 1;
    } catch { return false; }
  }

  async function read(draft: Draft): Promise<Publication | undefined> {
    try {
      const { head, params } = binding(draft);
      const { rows } = await pool.query<PublicationRow>(verified + `
        SELECT p.status, p.head, p.pull_number::float8 AS pull_number FROM iris_publications p
        JOIN verified a ON p.run_id = a.run_id WHERE p.head = $14`, params);
      if (rows[0]) return publicationResult(head, rows[0]);
    } catch { return; }
  }

  return { reserve, finish, read };
}
