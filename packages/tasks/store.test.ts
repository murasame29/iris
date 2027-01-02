import assert from "node:assert/strict";
import { withTestDatabase } from "./test-database.ts";
import { test } from "node:test";
import type { Pool } from "pg";
import { taskStore, type RunRequest } from "./store.ts";

const ref = { ownerId: "1001", taskId: "task-a", runId: "run-a" };
const base = { ...ref, attempt: 0, sha: "a".repeat(40) };
const fix = { ...ref, attempt: 1, sha: "b".repeat(40) };
const last = { ...ref, attempt: 2, sha: "c".repeat(40) };

test("invalid keys, SHA, attempt and outcome never reach PostgreSQL", async () => {
  const store = taskStore(new Proxy({} as Pool, { get() { throw Error("unexpected database access"); } }));
  assert.equal(await store.createTask("", ref.taskId), false);
  assert.equal(await store.getTask(ref.ownerId, "../other"), undefined);
  assert.equal(await store.getRun({ ...ref, runId: "a".repeat(129) }), undefined);
  assert.equal(await store.createRun(ref, "main"), false);
  assert.equal(await store.getRequest({ ...ref, ownerId: "" }), undefined);
  for (const invalid of [null, {}, { harness: "codex-acp" }, { instruction: "fix" },
    { harness: "unknown", instruction: "fix" }, { harness: "kiro-cli", instruction: "  " },
    { harness: "kiro-crew", instruction: "x".repeat(8193) }, { harness: "kiro-cli", instruction: "fix", model: "x" }]) {
    assert.equal(await store.createRun(ref, base.sha, invalid as RunRequest), false);
  }
  assert.equal(await store.cancel({ ...ref, taskId: "\0" }), false);
  for (const attempt of [-1, 0.5, 3, NaN, Infinity]) {
    assert.equal(await store.claim({ ...base, attempt }), false);
  }
  assert.equal(await store.retry({ ...base, sha: "" }), false);
  assert.equal(await store.cancelAttempt({ ...base, sha: "" }), false);
  assert.equal(await store.finish(base, "running" as "failed"), false);
});

test("a lost commit acknowledgement cannot authorize an external launch", async () => {
  let discarded = false;
  const client = {
    async query(sql: string) {
      if (sql === "COMMIT" || sql === "ROLLBACK") throw Error("connection lost");
      return { rows: [{ state: "queued", attempt: null, baseSha: base.sha }], rowCount: 1 };
    },
    release(destroy: boolean) { discarded = destroy; },
  };
  const store = taskStore({ connect: async () => client } as unknown as Pool);
  await assert.rejects(store.claim(base), /connection lost/);
  assert.equal(discarded, true);
});

test("a stopped retry rolls back the tentative failure and cancels the same attempt before commit", async () => {
  const events: string[] = [];
  const client = {
    async query(sql: string, args: unknown[] = []) {
      if (sql.includes("FOR UPDATE OF r")) events.push("lock");
      else if (sql.startsWith("UPDATE iris_attempts")) {
        assert.deepEqual([args[0], args[1], args[3]], [base.runId, base.attempt, base.sha]);
        events.push("attempt " + args[2]);
      } else if (sql.startsWith("UPDATE iris_runs")) events.push("run " + args[1]);
      else events.push(sql);
      return { rows: [{ state: "running", attempt: 0, baseSha: base.sha }], rowCount: 1 };
    },
    release() {},
  };
  const store = taskStore({ connect: async () => client } as unknown as Pool);
  assert.equal(await store.retry(base, () => !events.includes("run retryable")), false);
  assert.deepEqual(events, [
    "BEGIN", "lock", "SAVEPOINT before_advance", "attempt failed", "run retryable",
    "ROLLBACK TO SAVEPOINT before_advance", "attempt cancelled", "run cancelled", "COMMIT",
  ]);
});

const url = process.env.IRIS_TEST_DATABASE_URL;
test("PostgreSQL upgrade preserves unassigned Runs and restricts request reads to the owner",
  { skip: !url && "set IRIS_TEST_DATABASE_URL" }, async () => {
    await withTestDatabase(async (pool, connect) => {
      const db = taskStore(pool);
      const old = { ...ref, baseSha: base.sha, state: "queued", attempt: null, sha: null };
      assert.deepEqual(await db.getRun(ref), old);
      assert.equal(await db.getRequest(ref), undefined);
      const selected = { ...ref, runId: "run-selected" };
      const other = { ...selected, ownerId: "1002" };
      const request = { harness: "kiro-cli", instruction: "  加算を直す。\n" } as const;
      assert.equal(await db.createRun(other, base.sha, request), false);
      assert.equal(await db.createRun(selected, base.sha, request), true);
      assert.equal(await db.createRun(selected, base.sha, { ...request, instruction: "overwritten" }), false);
      const fresh = connect();
      try {
        const reader = taskStore(fresh);
        assert.deepEqual(await reader.getRun(selected), { ...old, ...selected, harness: request.harness });
        assert.deepEqual(await reader.getRequest(selected), request);
        assert.equal(await reader.getRequest(other), undefined);
        assert.equal(await reader.getRequest({ ...selected, taskId: "task-b" }), undefined);
      } finally {
        await fresh.end();
      }
      for (const [harness, instruction] of [[null, "fix"], ["kiro-cli", null], ["unknown", "fix"],
        ["kiro-crew", "  "], ["codex-acp", "猫".repeat(2731)]]) {
        await assert.rejects(pool.query("UPDATE iris_runs SET harness = $1, instruction = $2 WHERE id = $3",
          [harness, instruction, ref.runId]), { code: "23514" });
      }
      assert.equal(await db.getRequest(ref), undefined);
    }, async legacy => {
      await legacy.query("INSERT INTO iris_tasks (id, owner_id) VALUES ($1, $2)", [ref.taskId, ref.ownerId]);
      await legacy.query("INSERT INTO iris_runs (id, task_id, base_sha) VALUES ($1, $2, $3)",
        [ref.runId, ref.taskId, base.sha]);
    });
  });

test("PostgreSQL persistence and concurrent workers", { skip: !url && "set IRIS_TEST_DATABASE_URL" }, async t => {
  await withTestDatabase(async (setup, connect) => {
    await t.test("owner checks cover Task, Run and every transition", async () => {
      const db = taskStore(setup);
      const other = { ...base, ownerId: "1002" };
      assert.equal(await db.createTask(ref.ownerId, ref.taskId), true);
      assert.equal(await db.createTask(other.ownerId, ref.taskId), false);
      assert.deepEqual(await db.getTask(ref.ownerId, ref.taskId), { ownerId: ref.ownerId, taskId: ref.taskId });
      assert.equal(await db.getTask(other.ownerId, ref.taskId), undefined);
      assert.equal(await db.createRun(other, base.sha), false);
      assert.equal(await db.createRun(ref, base.sha), true);
      assert.equal(await db.createRun(ref, fix.sha), false);
      assert.equal(await db.getRun(other), undefined);
      assert.equal(await db.claim(other), false);
      assert.equal(await db.cancel(other), false);
      assert.equal(await db.claim(fix), false);
      assert.equal(await db.claim({ ...base, sha: fix.sha }), false);
      assert.equal(await db.finish(base, "succeeded"), false);
      assert.deepEqual(await db.getRun(ref), { ...ref, state: "queued", baseSha: base.sha, attempt: null, sha: null });
    });

    await t.test("only one worker obtains a claim, even after closing every worker connection", async () => {
      const workers = connect();
      try {
        const db = taskStore(workers);
        const results = await Promise.all(Array.from({ length: 8 }, () => db.claim(base)));
        assert.equal(results.filter(Boolean).length, 1);
      } finally {
        await workers.end();
      }
      const fresh = connect();
      try {
        const db = taskStore(fresh);
        assert.deepEqual(await db.getRun(ref), { ...base, state: "running", baseSha: base.sha });
        assert.equal(await db.claim(base), false);
        for (const invalid of [{ ownerId: "1002" }, { taskId: "task-b" }, { sha: fix.sha }, { attempt: 1 }]) {
          assert.equal(await db.retry({ ...base, ...invalid }), false);
          assert.equal(await db.finish({ ...base, ...invalid }, "succeeded"), false);
        }
        assert.equal(await db.cancel({ ...ref, ownerId: "1002" }), false);
        assert.equal(await db.retry(base), true);
        assert.equal(await db.retry(base), false);
        assert.equal(await db.claim(last), false);
        assert.equal(await db.claim({ ...fix, sha: base.sha }), false);
        assert.equal(await db.claim(fix), true);
        assert.equal(await db.finish(base, "failed"), false);
        assert.equal(await db.retry(fix), true);
        assert.equal(await db.claim(last), true);
        assert.equal(await db.retry(last), false);
        assert.equal(await db.retry(last, () => false), false);
        assert.equal(await db.finish(last, "succeeded"), true);
        assert.equal(await db.cancel(ref), false);
        assert.equal(await db.claim(last), false);
        assert.equal(await db.finish(last, "failed"), false);
      } finally {
        await fresh.end();
      }
      assert.deepEqual(await taskStore(setup).getRun(ref), { ...last, state: "succeeded", baseSha: base.sha });
      const history = await setup.query(
        "SELECT attempt, outcome FROM iris_attempts WHERE run_id = $1 ORDER BY attempt", [ref.runId]);
      assert.deepEqual(history.rows, [
        { attempt: 0, outcome: "failed" }, { attempt: 1, outcome: "failed" }, { attempt: 2, outcome: "succeeded" },
      ]);
    });

    await t.test("cancellation closes queued, running and retryable Runs without affecting siblings", async () => {
      const db = taskStore(setup);
      for (const state of ["queued", "running", "retryable"]) {
        const run = { ...base, runId: "cancel-" + state };
        assert.equal(await db.createRun(run, run.sha), true);
        if (state !== "queued") assert.equal(await db.claim(run), true);
        if (state === "retryable") assert.equal(await db.retry(run), true);
        assert.equal(await db.cancel(run), true);
        assert.equal(await db.cancel(run), false);
        assert.equal(await db.claim(run), false);
        assert.equal(await db.claim({ ...fix, runId: run.runId }), false);
        assert.equal(await db.finish(run, "succeeded"), false);
        assert.equal(await db.retry(run), false);
        assert.equal((await db.getRun(run))?.state, "cancelled");
      }
      assert.equal((await db.getRun(ref))?.state, "succeeded");
    });

    await t.test("an old worker cannot cancel a later attempt or a different SHA", async () => {
      const db = taskStore(setup);
      const first = { ...base, runId: "worker-stop" };
      const next = { ...fix, runId: first.runId };
      assert.equal(await db.createRun(first, first.sha), true);
      assert.equal(await db.cancelAttempt(first), false);
      assert.equal(await db.claim(first), true);
      assert.equal(await db.retry(first), true);
      assert.equal(await db.cancelAttempt(first), false);
      assert.equal(await db.claim(next), true);
      for (const wrong of [first, { ...next, sha: first.sha }, { ...next, ownerId: "1002" }]) {
        assert.equal(await db.cancelAttempt(wrong), false);
      }
      assert.deepEqual(await db.getRun(next), { ...next, baseSha: first.sha, state: "running" });
      assert.equal(await db.cancelAttempt(next), true);
      assert.equal(await db.cancelAttempt(next), false);
      assert.equal((await db.getRun(next))?.state, "cancelled");
    });

    await t.test("a stop while locking the Run or finishing the Attempt prevents success and retry", async () => {
      for (const action of ["finish", "retry"]) for (const lock of ["run", "attempt"]) {
        const run = { ...base, runId: "late-" + action + "-" + lock };
        const db = taskStore(setup);
        assert.equal(await db.createRun(run, run.sha), true);
        assert.equal(await db.claim(run), true);
        const blocker = await setup.connect();
        const worker = connect();
        try {
          const pid = (await worker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
          await blocker.query("BEGIN");
          const held = await blocker.query(lock === "run"
            ? "SELECT pg_backend_pid() AS pid FROM iris_runs WHERE id = $1 FOR UPDATE"
            : "SELECT pg_backend_pid() AS pid FROM iris_attempts WHERE run_id = $1 FOR UPDATE", [run.runId]);
          const stop = new AbortController();
          let checks = 0;
          const store = taskStore(worker);
          const guard = () => { checks++; return !stop.signal.aborted; };
          const pending = action === "retry" ? store.retry(run, guard) : store.finish(run, "succeeded", guard);
          let blocked = false;
          const limit = Date.now() + 3000;
          while (!blocked && Date.now() < limit) {
            const status = await setup.query("SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS waiting",
              [held.rows[0].pid, pid]);
            blocked = status.rows[0].waiting;
            if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
          }
          stop.abort();
          await blocker.query("ROLLBACK");
          assert.equal(await pending, false);
          assert.equal(blocked, true);
          assert.equal(checks, lock === "run" ? 1 : 2);
          assert.equal((await db.getRun(run))?.state, "cancelled");
          assert.equal(await db.claim({ ...fix, runId: run.runId }), false);
          const result = await setup.query("SELECT outcome FROM iris_attempts WHERE run_id = $1", [run.runId]);
          assert.deepEqual(result.rows, [{ outcome: "cancelled" }]);
        } finally {
          blocker.release(true);
          await worker.end();
        }
      }
    });

    await t.test("terminal failure cannot be reopened as a retry", async () => {
      const db = taskStore(setup);
      const run = { ...base, runId: "failed" };
      assert.equal(await db.createRun(run, run.sha), true);
      assert.equal(await db.claim(run), true);
      assert.equal(await db.finish(run, "failed"), true);
      assert.equal(await db.retry(run), false);
      assert.equal(await db.claim({ ...fix, runId: run.runId }), false);
      assert.equal(await db.cancel(run), false);
      assert.equal((await db.getRun(run))?.state, "failed");
    });

    await t.test("racing claim and stop leave no active attempt, and only one terminal outcome wins", async () => {
      const db = taskStore(setup);
      const stop = { ...base, runId: "race-stop" };
      assert.equal(await db.createRun(stop, stop.sha), true);
      const [, cancelled] = await Promise.all([db.claim(stop), db.cancel(stop)]);
      assert.equal(cancelled, true);
      assert.equal((await db.getRun(stop))?.state, "cancelled");
      const run = { ...base, runId: "race-finish" };
      assert.equal(await db.createRun(run, run.sha), true);
      assert.equal(await db.claim(run), true);
      const [finished, stopped] = await Promise.all([db.finish(run, "failed"), db.cancel(run)]);
      assert.notEqual(finished, stopped);
      assert.equal((await db.getRun(run))?.state, finished ? "failed" : "cancelled");
      assert.equal(await db.claim(run), false);
      assert.equal((await setup.query("SELECT 1 FROM iris_attempts WHERE outcome IS NULL")).rowCount, 0);
    });
  });
});

test("a new edit records a proposal separately from a failed test", {
  skip: !process.env.IRIS_TEST_DATABASE_URL && "set IRIS_TEST_DATABASE_URL",
}, async () => withTestDatabase(async pool => {
  const store = taskStore(pool);
  const request = { harness: "ollama", instruction: "Clarify the heading" } as const;
  assert.ok(await store.createTask(ref.ownerId, ref.taskId));
  assert.ok(await store.createRun(ref, base.sha, request));
  assert.deepEqual(await store.getRequest(ref), request);
  assert.ok(await store.claim(base));
  assert.ok(!await store.propose({ ...base, sha: "c".repeat(40) }, () => true));
  assert.ok(await store.propose(base, () => true));
  assert.equal((await pool.query("SELECT outcome FROM iris_attempts")).rows[0].outcome, "proposed");
  const edit = { ...ref, attempt: 1, sha: "b".repeat(40) };
  assert.ok(await store.claim(edit));
  assert.ok(!await store.propose(edit, () => true));
  assert.ok(await store.finish(edit, "succeeded"));
}));
