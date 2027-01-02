import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";

const migrations = [
  "001_tasks.sql", "002_run_requests.sql", "003_draft_approvals.sql",
  "004_reviews.sql", "005_live_edits.sql", "006_live_inputs.sql", "007_sandbox_runs.sql",
  "008_publications.sql", "009_review_goals.sql",
];
export const schemaVersion = migrations.length;

function requireValid(value: unknown): asserts value {
  if (!value) throw Error("Unexpected flowers PostgreSQL configuration");
}

// The manager always uses iris. Local integration tests use an isolated, random schema.
export async function migrateDatabase(pool: Pool, schema = "iris", signal?: AbortSignal) {
  requireValid(typeof schema === "string" && (schema === "iris" || /^iris_test_[a-f0-9]{24}$/.test(schema)));
  const files = await Promise.all(migrations.map(async (name, i) => {
    const sql = await readFile(new URL("../../packages/tasks/" + name, import.meta.url), "utf8");
    const version = i + 1;
    requireValid(Number(name.slice(0, 3)) === version && sql.trim());
    return { version, name, sql, sha256: createHash("sha256").update(sql).digest("hex") };
  }));
  signal?.throwIfAborted();
  const client = await pool.connect();
  let discard = false;
  try {
    // A waiter must see the other manager's committed history after acquiring the lock.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query("SET LOCAL search_path TO pg_catalog, pg_temp");
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query("SELECT pg_advisory_xact_lock(1769105779, 1)");
    signal?.throwIfAborted();
    const { rows: [ns] } = await client.query(`
      SELECT n.nspowner = current_user::regrole AND NOT EXISTS (
        SELECT FROM aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
        WHERE a.grantee <> n.nspowner AND a.privilege_type = 'CREATE') AS trusted,
        NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = n.oid)
          AND NOT EXISTS (SELECT FROM pg_proc WHERE pronamespace = n.oid)
          AND NOT EXISTS (SELECT FROM pg_type WHERE typnamespace = n.oid) AS empty,
        EXISTS (SELECT FROM pg_class WHERE relnamespace = n.oid AND relname = 'iris_migrations'
          AND relkind = 'r' AND relowner = n.nspowner) AS tracked
      FROM pg_namespace n WHERE n.nspname = $1`, [schema]);
    if (!ns) await client.query(`CREATE SCHEMA "${schema}" AUTHORIZATION CURRENT_USER`);
    else requireValid(ns.trusted && (ns.empty || ns.tracked));
    await client.query(`SET LOCAL search_path TO "${schema}", pg_temp`);
    if (!ns?.tracked) {
      await client.query("CREATE TABLE iris_migrations (version integer PRIMARY KEY, name text NOT NULL, sha256 text NOT NULL)");
    }
    const { rows } = await client.query("SELECT version, name, sha256 FROM iris_migrations ORDER BY version");
    requireValid(!ns?.tracked || rows.length > 0);
    for (const [i, row] of rows.entries()) {
      const file = files[i];
      requireValid(file && row.version === file.version && row.name === file.name && row.sha256 === file.sha256);
    }
    for (const file of files.slice(rows.length)) {
      signal?.throwIfAborted();
      await client.query(file.sql);
      await client.query("INSERT INTO iris_migrations (version, name, sha256) VALUES ($1, $2, $3)",
        [file.version, file.name, file.sha256]);
    }
    // A valid ledger must not conceal missing tables or a relation owned by another role.
    const tables = ["iris_tasks", "iris_runs", "iris_attempts", "iris_draft_approvals", "iris_reviews",
      "iris_live_inputs", "iris_sandbox_runs", "iris_publications", "iris_review_goals"];
    const found = await client.query(`SELECT relname FROM pg_class WHERE relnamespace = $1::regnamespace
      AND relname::text = ANY($2::text[]) AND relkind = 'r' AND relowner = current_user::regrole`, [schema, tables]);
    requireValid(found.rowCount === tables.length);
    signal?.throwIfAborted();
    await client.query("COMMIT");
  } catch {
    try { await client.query("ROLLBACK"); } catch { discard = true; }
    throw Error("PostgreSQL migration failed. Check schema ownership and migration history.");
  } finally { client.release(discard); }
}

const name = "iris-postgresql";
const pod = name + "-0";
const args = ["--context=admin@flowers", "--namespace=iris"];
const environment = () => ({ PATH: process.env.PATH, HOME: process.env.HOME, KUBECONFIG: process.env.KUBECONFIG, LANG: "C" });
const uid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function get(signal: AbortSignal, resources: string[], output = "json") {
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    childProcess.execFile("kubectl", [...args, "--request-timeout=10s", "get", ...resources, "-o", output],
      { env: environment(), signal, timeout: 12_000, killSignal: "SIGKILL", maxBuffer: 512 * 1024 },
      (error, text) => error ? reject(Error("Kubernetes read failed")) : resolve(text));
  });
}

async function identity(signal: AbortSignal) {
  const { items } = JSON.parse(await get(signal, ["statefulset.apps/" + name, "pod/" + pod]));
  requireValid(Array.isArray(items) && items.length === 2);
  const sts = items.find(o => o.kind === "StatefulSet");
  const child = items.find(o => o.kind === "Pod");
  for (const o of [sts, child]) {
    requireValid(o?.metadata.namespace === "iris" && uid.test(o.metadata.uid) && !o.metadata.deletionTimestamp);
  }
  const owners = child.metadata.ownerReferences?.filter((o: { controller?: boolean }) => o.controller === true);
  requireValid(sts.apiVersion === "apps/v1" && sts.metadata.name === name && sts.spec.replicas === 1
    && sts.status.readyReplicas === 1 && child.apiVersion === "v1" && child.metadata.name === pod
    && owners?.length === 1 && owners[0].kind === "StatefulSet" && owners[0].apiVersion === "apps/v1"
    && owners[0].name === name && owners[0].uid === sts.metadata.uid && child.status.phase === "Running"
    && child.status.conditions?.some((c: { type: string; status: string }) => c.type === "Ready" && c.status === "True"));
  return sts.metadata.uid + "/" + child.metadata.uid;
}

async function bounded<T>(work: Promise<T>, signal: AbortSignal, grace = 0) {
  let timer: NodeJS.Timeout | undefined;
  const stop = Promise.withResolvers<never>();
  const abort = () => { timer = setTimeout(() => stop.reject(Error("Database session stopped")), grace); };
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try { return await Promise.race([work, stop.promise]); }
  finally { signal.removeEventListener("abort", abort); clearTimeout(timer); }
}

export async function withFlowersDatabase<T>(context: string, signal: AbortSignal,
  use: (pool: Pool, lifetime: AbortSignal) => Promise<T>): Promise<T> {
  if (context !== "admin@flowers") throw Error("Explicit admin@flowers context required");
  if (signal.aborted || process.env.PGREPLICATION || process.env.NODE_PG_FORCE_NATIVE) throw Error("Invalid database environment");
  const failure = new AbortController();
  const lifetime = AbortSignal.any([signal, failure.signal]);
  const lost = () => failure.abort();
  let stage = "identity";
  try {
    const pinned = await identity(lifetime);
    let databaseSignal = lifetime;
    const verify = async () => {
      try {
        requireValid(await identity(databaseSignal) === pinned);
        databaseSignal.throwIfAborted();
      } catch { lost(); throw Error("Database Pod changed or unavailable"); }
    };
    stage = "port-forward";
    lifetime.throwIfAborted();
    // Keep the tunnel out of the terminal's SIGINT group. We still own and reap it below.
    const child = childProcess.spawn("kubectl", [...args, "port-forward", "--address=127.0.0.1", "pod/" + pod, ":5432"],
      { env: environment(), detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const reap = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    process.once("exit", reap);
    const closed = new Promise<void>(resolve => child.once("close", () => {
      process.off("exit", reap);
      lost();
      resolve();
    }));
    child.once("error", lost);
    child.once("exit", lost);
    child.stdout.on("error", lost);
    let pool: Pool | undefined;
    try {
      const ready = Promise.withResolvers<number>();
      let banner = "";
      const read = (chunk: string) => {
        banner += chunk;
        if (banner.length > 256) return lost();
        if (!banner.includes("\n")) return;
        child.stdout.off("data", read).resume();
        const match = /^Forwarding from 127\.0\.0\.1:([1-9][0-9]{3,4}) -> 5432\r?\n$/.exec(banner);
        const port = Number(match?.[1]);
        if (port >= 1024 && port <= 65535) ready.resolve(port);
        else lost();
      };
      child.stdout.setEncoding("utf8").on("data", read);
      const port = await bounded(ready.promise, AbortSignal.any([lifetime, AbortSignal.timeout(15_000)]));
      await verify();
      stage = "credentials";
      const encoded = await get(lifetime, ["secret/" + name], "jsonpath={.data.password}");
      const password = Buffer.from(encoded, "base64").toString("utf8");
      requireValid(/^[!-~]{20,256}$/.test(password) && Buffer.from(password).toString("base64") === encoded);
      stage = "connection";
      pool = new Pool({
        host: "127.0.0.1", port, user: "iris", database: "iris", ssl: false, sslnegotiation: "postgres",
        options: "-c search_path=iris,pg_temp", application_name: "iris", client_encoding: "UTF8",
        connectionTimeoutMillis: 20_000, statement_timeout: 20_000, idle_in_transaction_session_timeout: 30_000,
        idleTimeoutMillis: 60_000, max: 6,
        password: async () => { await verify(); return password; },
        async onConnect(client) {
          await verify();
          const result = await client.query(`SELECT 1 FROM pg_catalog.pg_roles r
            WHERE rolname = 'iris' AND current_user = rolname AND session_user = rolname AND current_database() = 'iris'
              AND inet_server_port() = 5432 AND rolcanlogin AND NOT (rolsuper OR rolcreaterole OR rolcreatedb
                OR rolreplication OR rolbypassrls) AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member = r.oid)`);
          if (result.rowCount !== 1) { lost(); throw Error("Unexpected PostgreSQL role"); }
        },
      });
      pool.on("error", lost);
      pool.on("connect", client => client.on("error", lost));
      (await pool.connect()).release();
      stage = "migration";
      await migrateDatabase(pool, "iris", lifetime);
      lifetime.throwIfAborted();
      stage = "session";
      // The consumer closes on SIGINT and may still need new connections during cleanup.
      // Only a lost database imposes a deadline on that cleanup.
      databaseSignal = failure.signal;
      const result = await bounded(use(pool, lifetime), databaseSignal, 10_000);
      requireValid(!failure.signal.aborted);
      return result;
    } finally {
      failure.abort();
      try {
        if (pool) await bounded(pool.end(), AbortSignal.timeout(5_000));
      } finally {
        reap();
        await bounded(closed, AbortSignal.timeout(5_000));
      }
    }
  } catch { throw Error("flowers PostgreSQL " + stage + " failed"); }
}
