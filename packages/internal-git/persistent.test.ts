import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { taskStore } from "../tasks/store.ts";
import { withTestDatabase } from "../tasks/test-database.ts";
import type { Checks, Current, Draft } from "./draft.ts";
import { persistentApprovals } from "./persistent.ts";

const owner = "1001";
const ref = { ownerId: owner, taskId: "task-a", runId: "run-a" };
const base = { ...ref, attempt: 0, sha: "a".repeat(40) };
const fix = { ...ref, attempt: 1, sha: "b".repeat(40) };
const target = { repoId: 4_500_000_000, repo: "iris/example", branch: "release/1.x", baseSha: base.sha };
const draft: Draft = { ...fix, ...target, ciRunId: "201", ciJobId: "301", workflowSha: "c".repeat(40), tests: 2 };
const live: Current = {
  target, headSha: fix.sha, run: { ...fix, baseSha: base.sha, state: "succeeded" },
  ci: { sha: fix.sha, runId: "201", jobId: "301", workflowSha: draft.workflowSha,
    conclusion: "success", exit: 0, tests: 2, passed: 2 },
};
const checks: Checks = { current: async () => live, canWrite: async () => true };
const postgres = { skip: !process.env.IRIS_TEST_DATABASE_URL && "set IRIS_TEST_DATABASE_URL" };

async function setup(pool: Pool) {
  const store = taskStore(pool);
  assert.ok(await store.createTask(owner, ref.taskId));
  assert.ok(await store.createRun(ref, base.sha));
  assert.ok(await store.claim(base));
  assert.ok(await store.retry(base));
  assert.ok(await store.claim(fix));
  return store;
}

test("invalid approvals never reach the database and unexpected fields are not persisted", async () => {
  const args: unknown[][] = [];
  const pool = { async query(_sql: string, params: unknown[]) { args.push(params); return { rowCount: 1 }; } };
  const gate = persistentApprovals(pool as unknown as Pool, checks);
  assert.equal(await gate.register("", draft), false);
  assert.equal(await gate.register("id", { ...draft, branch: "../main" }), false);
  assert.equal(await gate.register("id", { ...draft, tests: 0 }), false);
  assert.equal(await gate.consume("id", ""), undefined);
  assert.equal(await gate.cancel("id", "a/b"), false);
  assert.deepEqual(args, []);
  const input = { ...draft, token: "private", log: "private" };
  assert.ok(await gate.register("approval", input));
  assert.equal(args.length, 1);
  assert.doesNotMatch(JSON.stringify(args), /private/);
});

test("an uncertain reservation or final write never returns permission to submit", async () => {
  for (const failAt of ["reserve", "finish"]) {
    let writes = 0;
    const pool = {
      async query(sql: string) {
        if (sql.includes("RETURNING")) {
          if (failAt === "reserve") throw Error("private");
          return { rows: [{ ...draft, revision: "99" }] };
        }
        if (sql.startsWith("SELECT")) return { rowCount: 1 };
        throw Error("lost commit acknowledgement");
      },
    };
    const gate = persistentApprovals(pool as unknown as Pool, { ...checks, canWrite: async () => { writes++; return true; } });
    assert.equal(await gate.consume("approval", owner), undefined);
    assert.equal(writes, failAt === "reserve" ? 0 : 1);
  }
});

test("the final guard runs under the exact claim lock, after all external checks, and fails closed", async () => {
  for (const mode of ["ok", "revoked", "cancelled", "throw", "commit", "rollback"]) {
    const events: string[] = [];
    const pool = {
      async query(sql: string) {
        return sql.includes("RETURNING") ? { rows: [{ ...draft, revision: "99" }] } : { rowCount: 1 };
      },
      async connect() {
        events.push("connect");
        return {
          async query(sql: string, params?: string[]) {
            if (sql.startsWith("SELECT") || sql.startsWith("UPDATE")) {
              assert.match(sql, /state = 'checking' AND xmin::text = \$3/);
              assert.deepEqual(params?.slice(0, 3), ["id", owner, "99"]);
              if (sql.startsWith("SELECT")) {
                assert.match(sql, /FOR UPDATE$/);
                events.push("lock");
                return { rowCount: mode === "cancelled" ? 0 : 1 };
              }
              events.push(params![3]);
              return { rowCount: 1 };
            }
            events.push(sql);
            if ((sql === "COMMIT" && mode === "commit") || (sql === "ROLLBACK" && mode === "rollback")) throw Error();
          },
          release(discard: boolean) { events.push(discard ? "discard" : "release"); },
        };
      },
    };
    const gate = persistentApprovals(pool as unknown as Pool, {
      async current() { events.push("current"); return live; },
      async canWrite() { events.push("permission"); return true; },
    });
    const result = await gate.consume("id", owner, () => {
      events.push("guard");
      if (mode === "throw" || mode === "rollback") throw Error("private");
      return mode !== "revoked";
    });
    assert.deepEqual(result, mode === "ok" ? draft : undefined);
    const expected = ["current", "permission", "current", "connect", "BEGIN", "lock"];
    if (mode !== "cancelled") expected.push("guard");
    if (["ok", "revoked", "commit"].includes(mode)) expected.push(mode === "revoked" ? "denied" : "consumed", "COMMIT");
    if (mode !== "ok" && mode !== "revoked") expected.push("ROLLBACK");
    assert.deepEqual(events, [...expected, mode === "rollback" ? "discard" : "release"]);
  }
});

test("PostgreSQL denies an approval revoked while the final check waits for its row lock", postgres, async () => {
  await withTestDatabase(async (pool, connect) => {
    assert.ok(await (await setup(pool)).finish(fix, "succeeded"));
    const blocker = await pool.connect();
    const worker = connect();
    try {
      const pid = (await worker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await blocker.query("BEGIN");
      const blockerPid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const gate = persistentApprovals(worker, {
        ...checks,
        async canWrite() {
          const held = await blocker.query(
            "SELECT 1 FROM iris_draft_approvals WHERE id = 'locked' AND state = 'checking' FOR UPDATE");
          return held.rowCount === 1;
        },
      });
      assert.ok(await gate.register("locked", draft));
      let allowed = true, blocked = false, calls = 0;
      const pending = gate.consume("locked", owner, () => { calls++; return allowed; });
      const limit = Date.now() + 3000;
      while (!blocked && Date.now() < limit) {
        const status = await pool.query("SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS waiting", [blockerPid, pid]);
        blocked = status.rows[0].waiting;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(blocked);
      assert.equal(calls, 0);
      allowed = false;
      await blocker.query("ROLLBACK");
      assert.equal(await pending, undefined);
      assert.equal(calls, 1);
      assert.deepEqual((await pool.query("SELECT state FROM iris_draft_approvals")).rows, [{ state: "denied" }]);
      assert.equal(await gate.consume("locked", owner, () => true), undefined);
      const fresh = persistentApprovals(worker, checks);
      assert.ok(await fresh.register("fresh", draft));
      assert.deepEqual(await fresh.consume("fresh", owner, () => true), draft);
    } finally {
      blocker.release(true);
      await worker.end();
    }
  });
});

test("PostgreSQL binds the owner and successful revision, then allows one consumer across connections", postgres, async () => {
  await withTestDatabase(async (pool, connect) => {
    const store = await setup(pool);
    let reads = 0, permissions = 0;
    const counted: Checks = {
      async current() { reads++; return live; },
      async canWrite() { permissions++; return true; },
    };
    const a = persistentApprovals(pool, counted);
    assert.equal(await a.register("running", draft), false);
    assert.ok(await store.finish(fix, "succeeded"));
    for (const patch of [{ ownerId: "other" }, { taskId: "other" }, { runId: "other" }, { attempt: 2 },
      { sha: "e".repeat(40) }, { baseSha: "f".repeat(40) }]) {
      assert.equal(await a.register("wrong", { ...draft, ...patch }), false);
    }
    await pool.query("UPDATE iris_attempts SET outcome = 'failed' WHERE run_id = $1 AND attempt = 1", [ref.runId]);
    assert.equal(await a.register("bad-outcome", draft), false);
    await pool.query("UPDATE iris_attempts SET outcome = 'succeeded' WHERE run_id = $1 AND attempt = 1", [ref.runId]);
    const other = connect();
    try {
      const b = persistentApprovals(other, counted);
      const input = { ...draft, secret: "must-not-persist" };
      const registrations = await Promise.all([a.register("id", input), b.register("id", input)]);
      assert.equal(registrations.filter(Boolean).length, 1);
      assert.equal(await b.consume("id", "other"), undefined);
      assert.equal(await b.cancel("id", "other"), false);
      const decisions = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? a : b).consume("id", owner)));
      assert.deepEqual(decisions.filter(Boolean), [draft]);
      assert.ok(Object.isFrozen(decisions.find(Boolean)));
      assert.deepEqual([reads, permissions], [2, 1]);
    } finally { await other.end(); }
    const fresh = connect();
    try {
      const restarted = persistentApprovals(fresh, counted);
      assert.equal(await restarted.register("id", draft), false);
      assert.equal(await restarted.cancel("id", owner), false);
      assert.equal(await restarted.consume("id", owner), undefined);
      const { rows } = await fresh.query("SELECT * FROM iris_draft_approvals");
      assert.equal(rows.length, 1);
      assert.equal(rows[0].state, "consumed");
      assert.doesNotMatch(JSON.stringify(rows), /must-not-persist/);
    } finally { await fresh.end(); }
  });
});

test("PostgreSQL cancellation wins during either snapshot or the write permission lookup", postgres, async () => {
  await withTestDatabase(async (pool, connect) => {
    assert.ok(await (await setup(pool)).finish(fix, "succeeded"));
    const other = connect();
    try {
      const b = persistentApprovals(other, checks);
      for (const stage of ["before", "current", "write", "verified"]) {
        const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
        let reads = 0;
        async function pause(at: string) {
          if (stage === at) { entered.resolve(); await release.promise; }
        }
        const a = persistentApprovals(pool, {
          async current() { await pause(++reads === 1 ? "current" : "verified"); return live; },
          async canWrite() { await pause("write"); return true; },
        });
        assert.ok(await a.register(stage, draft));
        const pending = stage === "before" ? undefined : a.consume(stage, owner);
        try {
          if (pending) await Promise.race([entered.promise, pending.then(() => assert.fail("claim lost"))]);
          assert.ok(await b.cancel(stage, owner));
        } finally { release.resolve(); }
        assert.equal(await pending, undefined);
        assert.equal(await b.consume(stage, owner), undefined);
        assert.equal(await a.register(stage, draft), false);
      }
    } finally { await other.end(); }
  });
});

test("PostgreSQL rejects stale or failed checks and never resumes an interrupted reservation", postgres, async () => {
  await withTestDatabase(async (pool, connect) => {
    assert.ok(await (await setup(pool)).finish(fix, "succeeded"));
    const b = persistentApprovals(pool, checks);
    let moved = false;
    for (const [id, hooks] of [
      ["error", { ...checks, canWrite: async () => { throw Error("must-not-persist"); } }],
      ["stale", { current: async () => moved ? { ...live, headSha: base.sha } : live,
        canWrite: async () => { moved = true; return true; } }],
    ] as const) {
      const gate = persistentApprovals(pool, hooks);
      assert.ok(await gate.register(id, draft));
      assert.equal(await gate.consume(id, owner), undefined);
      assert.equal(await b.consume(id, owner), undefined);
      assert.equal(await b.register(id, draft), false);
    }
    const worker = connect();
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const gate = persistentApprovals(worker, {
      ...checks, async current() { entered.resolve(); await release.promise; return live; },
    });
    assert.ok(await b.register("interrupted", draft));
    const pending = gate.consume("interrupted", owner);
    try {
      await Promise.race([entered.promise, pending.then(() => assert.fail("claim lost"))]);
    } finally {
      // The reservation is committed and the callback holds no connection.
      await worker.end();
      release.resolve();
    }
    assert.equal(await pending, undefined);
    assert.equal(await b.consume("interrupted", owner), undefined);
    assert.equal(await b.register("interrupted", draft), false);
    const { rows } = await pool.query("SELECT * FROM iris_draft_approvals ORDER BY id");
    assert.deepEqual(rows.map(row => row.state), ["denied", "checking", "denied"]);
    assert.doesNotMatch(JSON.stringify(rows), /must-not-persist/);
    assert.ok(await b.cancel("interrupted", owner));
    assert.ok(await b.register("renewed", draft));
    assert.deepEqual(await b.consume("renewed", owner), draft);
  });
});
