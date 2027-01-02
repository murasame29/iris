import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";

export async function withTestDatabase<T>(
  test: (pool: Pool, connect: () => Pool) => Promise<T>,
  seedLegacy?: (pool: Pool) => Promise<void>,
) {
  const url = process.env.IRIS_TEST_DATABASE_URL;
  if (!url || !URL.canParse(url)) throw Error("Expected a local PostgreSQL test URL");
  const parsed = new URL(url);
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || parsed.hostname !== "127.0.0.1"
    || !parsed.port || parsed.search || parsed.hash || !/^\/[a-zA-Z0-9_-]+$/.test(parsed.pathname)) {
    throw Error("Expected 127.0.0.1, an explicit port and database, and no URL options");
  }
  const schema = "iris_test_" + randomBytes(12).toString("hex");
  const connect = () => new Pool({ connectionString: url, options: "-c search_path=" + schema,
    connectionTimeoutMillis: 5000, statement_timeout: 10000 });
  const setup = connect();
  try {
    await setup.query("CREATE SCHEMA " + schema);
    try {
      assert.equal((await setup.query("SELECT current_schema() AS name")).rows[0].name, schema);
      await setup.query(await readFile(new URL("./001_tasks.sql", import.meta.url), "utf8"));
      await seedLegacy?.(setup);
      await setup.query(await readFile(new URL("./002_run_requests.sql", import.meta.url), "utf8"));
      await setup.query(await readFile(new URL("./003_draft_approvals.sql", import.meta.url), "utf8"));
      await setup.query(await readFile(new URL("./004_reviews.sql", import.meta.url), "utf8"));
      await setup.query(await readFile(new URL("./005_live_edits.sql", import.meta.url), "utf8"));
      await setup.query(await readFile(new URL("./006_live_inputs.sql", import.meta.url), "utf8"));
      await setup.query(await readFile(new URL("./007_sandbox_runs.sql", import.meta.url), "utf8"));
      await setup.query(await readFile(new URL("./008_publications.sql", import.meta.url), "utf8"));
      await setup.query(await readFile(new URL("./009_review_goals.sql", import.meta.url), "utf8"));
      return await test(setup, connect);
    } finally {
      await setup.query("DROP SCHEMA " + schema + " CASCADE");
    }
  } finally {
    await setup.end();
  }
}
