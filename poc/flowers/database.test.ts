import assert from "node:assert/strict";
import childProcess, { type ExecFileOptions, type SpawnOptions } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { Client, Pool } from "pg";
import { withTestDatabase } from "../../packages/tasks/test-database.ts";
import { migrateDatabase, withFlowersDatabase } from "./database.ts";

const context = "admin@flowers";
const password = "mock".repeat(12);
const encoded = Buffer.from(password).toString("base64");

function fake(t: TestContext, expected = password) {
  const controller = { apiVersion: "apps/v1", kind: "StatefulSet", name: "iris-postgresql", uid: randomUUID(), controller: true };
  const pod = {
    apiVersion: "v1", kind: "Pod",
    metadata: { namespace: "iris", name: "iris-postgresql-0", uid: randomUUID(), ownerReferences: [controller] },
    status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] },
  };
  const sts = { apiVersion: "apps/v1", kind: "StatefulSet",
    metadata: { namespace: "iris", name: controller.name, uid: controller.uid },
    spec: { replicas: 1 }, status: { readyReplicas: 1 } };
  const state = { pod, sts, reads: 0, secrets: 0, starts: 0, kills: 0, changeAt: 0, privileged: false,
    secret: Buffer.from(expected).toString("base64"), banner: "Forwarding from 127.0.0.1:34821 -> 5432\n", committed: false };
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), exitCode: null as number | null, signalCode: null as string | null,
    kill(signal: string) {
      state.kills++;
      child.signalCode = signal;
      child.emit("exit");
      child.emit("close");
    },
  });
  function command(file: string, args: string[], opts: SpawnOptions | ExecFileOptions) {
    assert.equal(file, "kubectl");
    assert.deepEqual(args.slice(0, 2), ["--context=admin@flowers", "--namespace=iris"]);
    assert.ok(opts.env && !Object.keys(opts.env).some(k => k.startsWith("PG")));
    assert.ok(!JSON.stringify(args).includes(expected));
  }
  t.mock.method(childProcess, "execFile", (file: string, args: string[], opts: ExecFileOptions,
    done: (err: null, text: string) => void) => {
    command(file, args, opts);
    const cmd = args.slice(2);
    assert.deepEqual(cmd.slice(0, 2), ["--request-timeout=10s", "get"]);
    if (cmd[2] === "secret/iris-postgresql") {
      assert.deepEqual(cmd.slice(3), ["-o", "jsonpath={.data.password}"]);
      state.secrets++;
      return done(null, state.secret);
    }
    assert.deepEqual(cmd.slice(2), ["statefulset.apps/iris-postgresql", "pod/iris-postgresql-0", "-o", "json"]);
    if (++state.reads === state.changeAt) pod.metadata.uid = randomUUID();
    done(null, JSON.stringify({ items: [pod, sts] }));
  });
  t.mock.method(childProcess, "spawn", (file: string, args: string[], opts: SpawnOptions) => {
    command(file, args, opts);
    assert.equal(opts.detached, true);
    assert.deepEqual(args.slice(2), ["port-forward", "--address=127.0.0.1", "pod/iris-postgresql-0", ":5432"]);
    state.starts++;
    queueMicrotask(() => {
      child.stdout.write(state.banner.slice(0, 12));
      child.stdout.write(state.banner.slice(12));
    });
    return child;
  });
  // No socket, kubectl process, host Secret or database connection is used.
  t.mock.method(Pool.prototype, "connect", async function (this: Pool) {
    const o = this.options;
    assert.equal(o.host, "127.0.0.1");
    assert.equal(o.port, 34821);
    assert.equal(o.database, "iris");
    assert.equal(o.user, "iris");
    assert.equal(o.options, "-c search_path=iris,pg_temp");
    assert.equal(o.ssl, false);
    assert.ok(typeof o.password === "function");
    const supplied = await o.password();
    // Exercise pg's parameter handling without opening a socket. Never stringify a password on failure.
    assert.ok(supplied === expected && new Client({ ...o, password: supplied }).password === expected);
    const client = {
      async query(sql: string) {
        if (sql === "COMMIT") state.committed = true;
        if (sql.startsWith("SELECT relname FROM pg_class")) return { rows: [], rowCount: 9 };
        return { rows: [], rowCount: state.privileged ? 0 : 1 };
      },
      release() {},
    };
    await o.onConnect!(client as never);
    return client;
  });
  return { state, child };
}

test("flowers PostgreSQL only accepts the explicit context, Ready Pod and matching StatefulSet controller", async t => {
  const { state } = fake(t);
  const use = async () => assert.fail("unexpected session");
  const signal = new AbortController().signal;
  await assert.rejects(withFlowersDatabase("flowers", signal, use), /context/);
  await assert.rejects(withFlowersDatabase(context, AbortSignal.abort(), use));
  assert.equal(state.reads, 0);
  state.pod.status.conditions[0].status = "False";
  await assert.rejects(withFlowersDatabase(context, signal, use), /identity/);
  state.pod.status.conditions[0].status = "True";
  state.sts.metadata.uid = randomUUID();
  await assert.rejects(withFlowersDatabase(context, signal, use), /identity/);
  assert.equal(state.starts, 0);
  assert.equal(state.secrets, 0);
});

// All printable, non-space ASCII characters, including shell and URI metacharacters.
const printable = Array.from({ length: 94 }, (_, i) => String.fromCharCode(i + 33)).join("");
for (const length of [20, 40, 94, 256]) {
  test("pg receives the unchanged generated password at length " + length, async t => {
    const value = length === 40 ? "a".repeat(40) : printable.repeat(3).slice(0, length);
    const { state } = fake(t, value);
    await withFlowersDatabase(context, new AbortController().signal, async () => {});
    assert.equal(state.committed, true);
    assert.equal(state.kills, 1);
  });
}

for (const [problem, value] of Object.entries({
  short: "a".repeat(19), long: "a".repeat(257), space: password + " ", tab: password + "\t",
  newline: password + "\n", control: password + "\0", del: password + "\x7f", unicode: password + "あ",
})) {
  test("database password rejected before connecting for " + problem, async t => {
    const { state } = fake(t, value);
    await assert.rejects(withFlowersDatabase(context, new AbortController().signal, async () => {}),
      /^Error: flowers PostgreSQL credentials failed$/);
    assert.equal(state.kills, 1);
  });
}

for (const problem of ["public", "port", "before", "after", "malformed", "privileged"] as const) {
  test("database tunnel rejects " + problem + " and reaps kubectl without publishing data", async t => {
    const { state } = fake(t);
    if (problem === "public") state.banner = state.banner.replace("127.0.0.1", "0.0.0.0");
    if (problem === "port") state.banner = state.banner.replace("34821", "70000");
    if (problem === "before") state.changeAt = 2;
    if (problem === "after") state.changeAt = 4;
    if (problem === "malformed") state.secret += "!";
    if (problem === "privileged") state.privileged = true;
    let used = false;
    await assert.rejects(withFlowersDatabase(context, new AbortController().signal, async () => { used = true; }),
      /^Error: flowers PostgreSQL (port-forward|credentials|connection) failed$/);
    assert.equal(used, false);
    assert.equal(state.committed, false);
    assert.equal(state.kills, 1);
    if (problem === "public" || problem === "port" || problem === "before") assert.equal(state.secrets, 0);
  });
}

test("database abort reaches the consumer, closes the pool and stops the port-forward", async t => {
  const { state } = fake(t);
  const stop = new AbortController();
  let used: Pool | undefined;
  const value = await withFlowersDatabase(context, stop.signal, async (pool, life) => {
    used = pool;
    assert.ok(state.committed);
    assert.equal(life.aborted, false);
    stop.abort();
    assert.equal(life.aborted, true);
    return "stopped";
  });
  assert.equal(value, "stopped");
  assert.ok(used?.ended);
  assert.equal(state.kills, 1);
});

test("operator shutdown keeps the tunnel and new database connections available until cleanup finishes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { state } = fake(t);
  const stop = new AbortController();
  const started = Promise.withResolvers<Pool>();
  const finish = Promise.withResolvers<void>();
  const run = withFlowersDatabase(context, stop.signal, async (pool, lifetime) => {
    started.resolve(pool);
    await finish.promise;
    assert.ok(lifetime.aborted);
    (await pool.connect()).release();
    return "clean";
  });
  void run.catch(() => {});
  const pool = await started.promise;
  stop.abort();
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(pool.ending, false);
  assert.equal(state.kills, 0);
  finish.resolve();
  assert.equal(await run, "clean");
  assert.ok(pool.ended);
  assert.equal(state.kills, 1);
});

test("a database failure during operator shutdown still bounds a stalled consumer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { state } = fake(t);
  const stop = new AbortController();
  const started = Promise.withResolvers<Pool>();
  const run = withFlowersDatabase(context, stop.signal, async pool => {
    started.resolve(pool);
    await new Promise<void>(() => {});
  });
  const rejected = assert.rejects(run, /^Error: flowers PostgreSQL session failed$/);
  const pool = await started.promise;
  stop.abort();
  t.mock.timers.tick(20_000);
  pool.emit("error", Error("database lost"));
  t.mock.timers.tick(9_999);
  await setImmediate();
  assert.equal(pool.ending, false);
  assert.equal(state.kills, 0);
  t.mock.timers.tick(1);
  await rejected;
  assert.ok(pool.ended);
  assert.equal(state.kills, 1);
});

test("losing the tunnel aborts the service and errors cannot contain raw diagnostics", async t => {
  const { child, state } = fake(t);
  let stopped = false;
  await assert.rejects(withFlowersDatabase(context, new AbortController().signal, async (_, life) => {
    child.exitCode = 1;
    child.emit("exit");
    child.emit("close");
    stopped = life.aborted;
    return "not success";
  }), /^Error: flowers PostgreSQL session failed$/);
  assert.equal(stopped, true);
  assert.equal(state.kills, 0);
});

test("a failed consumer cannot expose password, kubectl output or driver diagnostics", async t => {
  const { state } = fake(t);
  await assert.rejects(withFlowersDatabase(context, new AbortController().signal, async () => {
    throw Error(password + encoded);
  }), /^Error: flowers PostgreSQL session failed$/);
  assert.equal(state.kills, 1);
});

test("migration rejects non-Iris schemas and rolls back failures without leaking driver errors", async () => {
  const events: string[] = [];
  const pool = { connect: async () => ({
    async query(sql: string) {
      if (sql.includes("pg_advisory_xact_lock")) events.push("lock");
      if (sql.startsWith("CREATE TABLE iris_tasks")) throw Error(encoded);
      if (sql === "COMMIT" || sql === "ROLLBACK") events.push(sql);
      return { rows: [] };
    },
    release() { events.push("release"); },
  }) } as unknown as Pool;
  await assert.rejects(migrateDatabase(pool, "public"));
  assert.deepEqual(events, []);
  await assert.rejects(migrateDatabase(pool), /^Error: PostgreSQL migration failed\. Check schema ownership and migration history\.$/);
  assert.deepEqual(events, ["lock", "ROLLBACK", "release"]);
});

test("PostgreSQL serializes upgrades, preserves rows and rejects unknown history or untracked tables",
  { skip: !process.env.IRIS_TEST_DATABASE_URL && "set IRIS_TEST_DATABASE_URL" }, async () => {
    await withTestDatabase(async (pool, reconnect) => {
      const existing = (await pool.query("SELECT current_schema() AS name")).rows[0].name;
      await assert.rejects(migrateDatabase(pool, existing), /migration failed/);
      const schema = "iris_test_" + randomBytes(12).toString("hex");
      await pool.query("CREATE SCHEMA " + schema);
      const other = reconnect();
      try {
        await Promise.all([migrateDatabase(pool, schema), migrateDatabase(other, schema)]);
        await pool.query(`INSERT INTO ${schema}.iris_tasks(id,owner_id) VALUES ('task','owner')`);
        await migrateDatabase(other, schema);
        assert.equal((await other.query(`SELECT owner_id FROM ${schema}.iris_tasks`)).rows[0].owner_id, "owner");
        const ledger = schema + ".iris_migrations";
        const { rows } = await pool.query("SELECT version FROM " + ledger + " ORDER BY version");
        assert.ok(rows.length >= 9);
        // Simulate upgrading a populated v7 database, then verify each new table is tracked.
        await pool.query(`DROP TABLE ${schema}.iris_review_goals`);
        await pool.query(`DROP TABLE ${schema}.iris_publications`);
        await pool.query("DELETE FROM " + ledger + " WHERE version >= 8");
        await Promise.all([migrateDatabase(pool, schema), migrateDatabase(other, schema)]);
        assert.equal((await other.query(`SELECT run_id FROM ${schema}.iris_publications LIMIT 0`)).rowCount, 0);
        assert.equal((await pool.query("SELECT name FROM " + ledger + " WHERE version = 8")).rows[0].name, "008_publications.sql");
        assert.equal((await other.query(`SELECT owner_id FROM ${schema}.iris_tasks`)).rows[0].owner_id, "owner");
        assert.equal((await pool.query("SELECT name FROM " + ledger + " WHERE version = 9")).rows[0].name, "009_review_goals.sql");
        await pool.query(`ALTER TABLE ${schema}.iris_review_goals RENAME TO missing`);
        await assert.rejects(migrateDatabase(other, schema), /migration failed/);
        await pool.query(`ALTER TABLE ${schema}.missing RENAME TO iris_review_goals`);
        await pool.query(`ALTER TABLE ${schema}.iris_publications RENAME TO missing`);
        await assert.rejects(migrateDatabase(other, schema), /migration failed/);
        await pool.query(`ALTER TABLE ${schema}.missing RENAME TO iris_publications`);
        assert.equal((await other.query(`SELECT run_id FROM ${schema}.iris_sandbox_runs LIMIT 0`)).rowCount, 0);
        assert.deepEqual(rows.map(r => r.version), rows.map((_, i) => i + 1));
        await pool.query(`ALTER TABLE ${schema}.iris_sandbox_runs RENAME TO missing`);
        await assert.rejects(migrateDatabase(other, schema), /migration failed/);
        await pool.query(`ALTER TABLE ${schema}.missing RENAME TO iris_sandbox_runs`);
        await pool.query("UPDATE " + ledger + " SET sha256 = repeat('0',64) WHERE version = 2");
        await assert.rejects(migrateDatabase(other, schema), /migration failed/);
        assert.equal((await pool.query("SELECT sha256 FROM " + ledger + " WHERE version = 2")).rows[0].sha256, "0".repeat(64));
        await pool.query("DELETE FROM " + ledger + " WHERE version = 1");
        await assert.rejects(migrateDatabase(pool, schema), /migration failed/);
        assert.equal((await pool.query(`SELECT count(*) FROM ${schema}.iris_tasks`)).rows[0].count, "1");
      } finally {
        await other.end();
        // Only this test's newly created random schema in the loopback-only database.
        await pool.query("DROP SCHEMA " + schema + " CASCADE");
      }
    });
  });
