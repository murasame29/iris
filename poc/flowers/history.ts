import { completedGoal } from "../harness/goal.ts";
import type { Pool } from "pg";
import { publicationResult, type PublicationRow } from "../../packages/internal-git/publications.ts";
import { approvedRefs } from "../../packages/internal-git/submission.ts";
import type { Repository } from "../../packages/repositories/github.ts";
import type { ReviewRun } from "../web/types.ts";

type Saved = PublicationRow & {
  summary: string | null; criteria: string[] | null; turns: number | null; checked_translation: boolean | null;
  id: string; task_id: string; harness: "ollama" | "kiro-cli"; instruction: string; initial: string;
  repo_id: number; repo: string; branch: string; path: string; base_sha: string; parent_sha: string | null;
  input_sha: string; sha: string; patch: string; baseline_uid: string; ci_run_id: string;
  ci_job_id: string; workflow_sha: string; tests: number; before_passed: number; approved: boolean; started: Date; ended: Date;
};

// The caller rechecks catalog.current before disclosing these snapshots. No workspace is reopened.
export async function history(pool: Pool, repos: Repository[]): Promise<ReviewRun[]> {
  const owner = repos[0]?.ownerId;
  if (!owner || repos.some(r => r.ownerId !== owner || !Number.isSafeInteger(r.id) || r.id <= 0)) return [];
  const targets = repos.map(({ id, name, branch, sha }) => ({ id, name, branch, sha }));
  const { rows } = await pool.query<Saved>(
    `SELECT r.id, r.task_id, r.harness, r.instruction, r.created_at AS started, v.created_at AS ended,
       first_value(r.instruction) OVER (PARTITION BY r.task_id, i.repo_id, i.repo, i.branch, i.base_sha, i.path
         ORDER BY r.created_at, r.id) AS initial,
       i.repo_id::float8 AS repo_id, i.repo, i.branch, i.path, i.base_sha, i.parent_sha,
       s.input_sha, s.baseline_uid, s.before_passed, s.tests::int AS tests, v.sha, v.ci_run_id, v.patch,
       v.ci_job_id, v.workflow_sha, coalesce(approval.local_approval, false) AS approved,
       g.summary, g.criteria, g.turns, g.checked_translation,
       p.status, p.head, p.pull_number::float8 AS pull_number
     FROM iris_tasks t
     JOIN iris_runs r ON r.task_id = t.id
     JOIN iris_live_inputs i ON (i.run_id, i.task_id, i.base_sha) = (r.id, t.id, r.base_sha)
     JOIN iris_reviews v ON (v.run_id, v.task_id, v.owner_id, v.base_sha, v.attempt, v.success)
       = (r.id, t.id, t.owner_id, r.base_sha, r.attempt, r.state)
     JOIN iris_sandbox_runs s ON (s.run_id, s.sha, s.ci_run_id, s.workflow_sha, s.tests)
       = (v.run_id, v.sha, v.ci_run_id, v.workflow_sha, v.tests)
       AND s.input_sha = coalesce(i.parent_sha, i.base_sha)
     LEFT JOIN iris_review_goals g ON g.run_id = s.run_id AND r.harness = 'kiro-cli'
     LEFT JOIN LATERAL (
       SELECT bool_or(a.id = r.id) AS local_approval, bool_or(a.id = 'publish-' || r.id) AS publication
       FROM iris_draft_approvals a
       WHERE a.id IN (r.id, 'publish-' || r.id) AND a.state = 'consumed' AND (a.run_id, a.task_id, a.owner_id, a.base_sha, a.attempt, a.sha)
         = (r.id, t.id, t.owner_id, i.base_sha, v.attempt, v.sha)
         AND (a.repo_id, a.repo, a.branch) = (i.repo_id, i.repo, i.branch)
         AND (a.ci_run_id, a.ci_job_id, a.workflow_sha, a.tests) = (v.ci_run_id, v.ci_job_id, v.workflow_sha, v.tests)
     ) approval ON true
     LEFT JOIN iris_publications p ON p.run_id = r.id AND approval.publication
     WHERE t.owner_id = $1 AND r.state = 'succeeded' AND r.attempt = 1 AND r.harness IN ('ollama', 'kiro-cli')
       AND r.instruction IS NOT NULL AND right(v.patch, 1) = chr(10)
       AND starts_with(v.patch, 'diff --git a/' || i.path || ' b/' || i.path || chr(10))
       AND (i.repo_id, i.repo, i.branch, i.base_sha) IN (
         SELECT id, name, branch, sha FROM jsonb_to_recordset($2::jsonb) AS allowed(id bigint, name text, branch text, sha text)
       )
     ORDER BY r.created_at DESC, r.id DESC LIMIT 20`, [owner, JSON.stringify(targets)]);

  return rows.map(row => ({
    id: row.id, taskId: row.task_id, runtime: "flowers", persistent: true, archived: true, readOnly: true,
    sample: false, scenario: "direct", state: "succeeded", approved: row.approved,
    harness: row.harness, instruction: row.instruction,
    ...(row.turns !== null && { goal: completedGoal(row.summary, row.criteria, row.turns, row.checked_translation) }),
    title: Array.from(row.initial.trim().replace(/\s+/gu, " ")).slice(0, 60).join(""),
    repository: { id: row.repo_id, name: row.repo, branch: row.branch, path: row.path },
    baseSha: row.base_sha, headSha: row.sha, patch: row.patch,
    ...(row.parent_sha && { continuedFrom: row.parent_sha }),
    ...(row.status && { publication: publicationResult(approvedRefs({
      ownerId: owner, taskId: row.task_id, runId: row.id, attempt: 1, sha: row.sha,
      repoId: row.repo_id, repo: row.repo, branch: row.branch, baseSha: row.base_sha,
      ciRunId: row.ci_run_id, ciJobId: row.ci_job_id, workflowSha: row.workflow_sha, tests: row.tests,
    }).head, row) }),
    startedAt: row.started.getTime(), endedAt: row.ended.getTime(),
    checks: [
      { sha: row.input_sha, runId: row.baseline_uid, tests: row.tests, passed: row.before_passed,
        attempt: 0, success: row.before_passed === row.tests },
      { sha: row.sha, runId: row.ci_run_id, tests: row.tests, passed: row.tests, attempt: 1, success: true },
    ],
  }));
}
