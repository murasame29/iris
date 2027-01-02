import type { Pool } from "pg";
import { draftApprovals, snapshot, validId, type Checks, type Draft } from "./draft.ts";

export function persistentApprovals(pool: Pool, checks: Checks) {
  async function register(id: string, input: Draft): Promise<boolean> {
    try {
      if (!validId(id) || !input) return false;
      const d = snapshot(input);
      if (!d) return false;
      // Only these fields cross the database boundary. The foreign keys bind both successful rows.
      const result = await pool.query(
        `INSERT INTO iris_draft_approvals
           (id, owner_id, task_id, run_id, attempt, base_sha, sha, repo_id, repo, branch,
            ci_run_id, ci_job_id, workflow_sha, tests)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (id) DO NOTHING`,
        [id, d.ownerId, d.taskId, d.runId, d.attempt, d.baseSha, d.sha, d.repoId, d.repo, d.branch,
          d.ciRunId, d.ciJobId, d.workflowSha, d.tests]);
      return result.rowCount === 1;
    } catch {
      return false;
    }
  }

  async function cancel(id: string, actorId: string): Promise<boolean> {
    if (!validId(id) || !validId(actorId)) return false;
    try {
      const result = await pool.query(
        `UPDATE iris_draft_approvals SET state = 'cancelled', updated_at = clock_timestamp()
         WHERE id = $1 AND owner_id = $2 AND state IN ('pending', 'checking')`, [id, actorId]);
      return result.rowCount === 1;
    } catch {
      return false;
    }
  }

  async function consume(id: string, actorId: string, canCommit?: () => boolean): Promise<Draft | undefined> {
    if (!validId(id) || !validId(actorId)) return;
    try {
      // Commit the reservation before callbacks. A crash leaves checking permanently ineligible.
      const { rows } = await pool.query<Draft & { revision: string }>(
        `UPDATE iris_draft_approvals SET state = 'checking', updated_at = clock_timestamp()
         WHERE id = $1 AND owner_id = $2 AND state = 'pending'
         RETURNING owner_id AS "ownerId", task_id AS "taskId", run_id AS "runId", attempt,
           base_sha AS "baseSha", sha, repo_id::float8 AS "repoId", repo, branch,
           ci_run_id AS "ciRunId", ci_job_id AS "ciJobId", workflow_sha AS "workflowSha",
           tests::float8 AS tests, xmin::text AS revision`, [id, actorId]);
      const claim = rows[0];
      if (!claim) return;

      // No transaction or connection is held across permission or CI lookups. Only the
      // exact row version reserved above may be consumed, even if another client cancels.
      const key = [id, actorId, claim.revision];
      const held = "WHERE id = $1 AND owner_id = $2 AND state = 'checking' AND xmin::text = $3";
      const active = async () => (await pool.query("SELECT 1 FROM iris_draft_approvals " + held, key)).rowCount === 1;
      const gate = draftApprovals({
        current: async d => await active() ? checks.current(d) : undefined,
        canWrite: async d => await active() && await checks.canWrite(d),
      });
      const draft = gate.register(id, claim) ? await gate.consume(id, actorId) : undefined;
      const update = "UPDATE iris_draft_approvals SET state = $4, updated_at = clock_timestamp() " + held;
      if (canCommit === undefined) {
        const result = await pool.query(update, [...key, draft ? "consumed" : "denied"]);
        return result.rowCount === 1 ? draft : undefined;
      }

      // Only a synchronous local guard runs under the lock. Recheck it after any wait
      // for the connection or the row, including a competing cancellation.
      const client = await pool.connect();
      let discard = false;
      try {
        await client.query("BEGIN");
        const row = await client.query("SELECT 1 FROM iris_draft_approvals " + held + " FOR UPDATE", key);
        if (row.rowCount !== 1) throw Error("Approval no longer held");
        const accepted = draft && canCommit() === true ? draft : undefined;
        const result = await client.query(update, [...key, accepted ? "consumed" : "denied"]);
        if (result.rowCount !== 1) throw Error("Approval update failed");
        await client.query("COMMIT");
        return accepted;
      } catch {
        try { await client.query("ROLLBACK"); } catch { discard = true; }
        return;
      } finally {
        client.release(discard);
      }
    } catch {
      // In particular, an ambiguous COMMIT is never permission to submit.
      return;
    }
  }

  return { register, consume, cancel };
}
