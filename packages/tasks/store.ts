import type { Pool, PoolClient } from "pg";
import { isHarnessId, isHarnessRequest, type HarnessId, type HarnessRequest } from "../harness/index.ts";

export type TaskRef = { ownerId: string; taskId: string };
export type RunRef = TaskRef & { runId: string };
export type Attempt = RunRef & { attempt: number; sha: string };
type Outcome = "succeeded" | "failed";
type State = "queued" | "running" | "retryable" | Outcome | "cancelled";
export type RunRequest = HarnessRequest;
export type Run = RunRef & {
  baseSha: string; state: State; attempt: number | null; sha: string | null; harness?: HarnessId;
};

type Change = { state: "cancelled" }
  | { state: "running" | "retryable" | Outcome | "cancelled"; attempt: number; sha: string; proposed?: boolean };
type LockedRun = Pick<Run, "state" | "baseSha" | "attempt">;

const id = (value: string) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
const commit = (value: string) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const key = ({ ownerId, taskId, runId }: RunRef) => [ownerId, taskId, runId];

const owned = `FROM iris_runs r JOIN iris_tasks t ON t.id = r.task_id
  WHERE t.owner_id = $1 AND t.id = $2 AND r.id = $3`;

// Every change takes the same Run lock before inspecting or modifying an Attempt.
async function apply(client: PoolClient, runId: string, run: LockedRun, change: Change) {
  let current = run.attempt;
  if (change.state === "running") {
    if (run.state === "queued") {
      if (change.attempt !== 0 || change.sha !== run.baseSha) return false;
    } else if (run.state !== "retryable" || current === null || change.attempt !== current + 1) {
      return false;
    }
    const insert = await client.query(
      "INSERT INTO iris_attempts (run_id, attempt, sha) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [runId, change.attempt, change.sha]);
    if (insert.rowCount !== 1) return false;
    current = change.attempt;
  } else if (run.state === "running") {
    if ("attempt" in change && change.attempt !== current) return false;
    const finish = await client.query(
      `UPDATE iris_attempts SET outcome = $3, finished_at = clock_timestamp()
       WHERE run_id = $1 AND attempt = $2 AND outcome IS NULL AND ($4::text IS NULL OR sha = $4)`,
      [runId, current, change.state === "retryable" ? (change.proposed ? "proposed" : "failed") : change.state,
        "attempt" in change ? change.sha : null]);
    if (finish.rowCount !== 1) return false;
  } else if ("attempt" in change || (run.state !== "queued" && run.state !== "retryable")) {
    return false;
  }

  const update = await client.query(
    "UPDATE iris_runs SET state = $2, attempt = $3, updated_at = clock_timestamp() WHERE id = $1",
    [runId, change.state, current]);
  return update.rowCount === 1;
}

export function taskStore(pool: Pool) {
  async function createTask(ownerId: string, taskId: string) {
    if (!id(ownerId) || !id(taskId)) return false;
    const result = await pool.query(
      "INSERT INTO iris_tasks (id, owner_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [taskId, ownerId]);
    return result.rowCount === 1;
  }

  async function getTask(ownerId: string, taskId: string): Promise<TaskRef | undefined> {
    if (!id(ownerId) || !id(taskId)) return;
    const result = await pool.query<TaskRef>(
      'SELECT owner_id AS "ownerId", id AS "taskId" FROM iris_tasks WHERE owner_id = $1 AND id = $2',
      [ownerId, taskId]);
    return result.rows[0];
  }

  async function createRun(ref: RunRef, baseSha: string, request?: RunRequest) {
    const values = key(ref);
    if (!values.every(id) || !commit(baseSha) || (request !== undefined && !isHarnessRequest(request))) return false;
    const result = await pool.query(
      `INSERT INTO iris_runs (id, task_id, base_sha, harness, instruction)
       SELECT $3, id, $4, $5, $6 FROM iris_tasks WHERE owner_id = $1 AND id = $2 ON CONFLICT DO NOTHING`,
      [...values, baseSha, request?.harness ?? null, request?.instruction ?? null]);
    return result.rowCount === 1;
  }

  async function getRequest(ref: RunRef): Promise<RunRequest | undefined> {
    const values = key(ref);
    if (!values.every(id)) return;
    const { rows } = await pool.query(
      `SELECT r.harness, r.instruction ${owned} AND r.harness IS NOT NULL`, values);
    if (!rows[0]) return;
    if (!isHarnessRequest(rows[0])) throw Error("Invalid stored Run request");
    return rows[0];
  }

  async function getRun(ref: RunRef): Promise<Run | undefined> {
    const values = key(ref);
    if (!values.every(id)) return;
    const result = await pool.query<Omit<Run, "harness"> & { harness: string | null }>(
      `SELECT t.owner_id AS "ownerId", t.id AS "taskId", r.id AS "runId", r.base_sha AS "baseSha",
         r.state, r.attempt, r.harness,
         (SELECT sha FROM iris_attempts WHERE run_id = r.id AND attempt = r.attempt) AS sha ${owned}`, values);
    if (!result.rows[0]) return;
    const { harness, ...run } = result.rows[0];
    if (harness === null) return run;
    if (!isHarnessId(harness)) throw Error("Invalid stored harness");
    return { ...run, harness };
  }

  async function changeRun(ref: RunRef, change: Change, canAdvance?: () => boolean) {
    const values = key(ref);
    if (!values.every(id)) return false;
    if ("attempt" in change && (!commit(change.sha) || !Number.isInteger(change.attempt)
      || change.attempt < 0 || change.attempt > 2)) return false;
    if (change.state === "retryable" && change.attempt >= 2) return false;

    const client = await pool.connect();
    let discard = false;
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<LockedRun>(
        `SELECT r.base_sha AS "baseSha", r.state, r.attempt ${owned} FOR UPDATE OF r`, values);
      if (!rows[0]) {
        await client.query("ROLLBACK");
        return false;
      }
      // Keep the Run lock if a blocked Attempt update outlives the deadline.
      const cancel = { ...change, state: "cancelled" as const };
      let cancelled = canAdvance !== undefined && canAdvance() !== true;
      if (canAdvance && !cancelled) await client.query("SAVEPOINT before_advance");
      let changed = await apply(client, values[2], rows[0], cancelled ? cancel : change);
      if (changed && canAdvance && !cancelled && canAdvance() !== true) {
        await client.query("ROLLBACK TO SAVEPOINT before_advance");
        changed = await apply(client, values[2], rows[0], cancel);
        cancelled = true;
      }
      await client.query(changed ? "COMMIT" : "ROLLBACK");
      return changed && !cancelled;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  return {
    createTask, getTask, createRun, getRun, getRequest,
    claim: (a: Attempt) => changeRun(a, { state: "running", attempt: a.attempt, sha: a.sha }),
    retry: (a: Attempt, canRetry?: () => boolean) =>
      changeRun(a, { state: "retryable", attempt: a.attempt, sha: a.sha }, canRetry),
    propose: (a: Attempt, canAdvance: () => boolean) => a.attempt === 0
      ? changeRun(a, { state: "retryable", attempt: 0, sha: a.sha, proposed: true }, canAdvance)
      : Promise.resolve(false),
    cancelAttempt: (a: Attempt) => changeRun(a, { state: "cancelled", attempt: a.attempt, sha: a.sha }),
    cancel: (ref: RunRef) => changeRun(ref, { state: "cancelled" }),
    async finish(a: Attempt, outcome: Outcome, canSucceed?: () => boolean) {
      if (outcome !== "succeeded" && outcome !== "failed") return false;
      return changeRun(a, { state: outcome, attempt: a.attempt, sha: a.sha },
        outcome === "succeeded" ? canSucceed : undefined);
    },
  };
}
