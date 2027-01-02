import { once } from "node:events";
import { readFile, unlink } from "node:fs/promises";
import { isIPv4, createServer } from "node:net";
import { createAdaptorServer } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { Pool } from "pg";
import { migrateDatabase, schemaVersion } from "../../poc/flowers/database.ts";
import { host, port } from "../../poc/web/http.ts";
import { control, type Active } from "./control.ts";
import { socketPath } from "./link.ts";

export function residentApp(active: () => Active | undefined, ready: () => Promise<boolean>, index: string) {
  const app = new Hono();
  app.onError((_e, c) => c.body(null, 503));
  app.use("*", async (c, next) => {
    if (c.req.header("Host") !== host || (c.req.header("Origin") && c.req.header("Origin") !== "http://" + host)) {
      return c.body(null, 403);
    }
    c.header("Cache-Control", "no-store");
    c.header("Content-Security-Policy", "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cross-Origin-Resource-Policy", "same-origin");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });
  app.get("/livez", c => c.body(null, 204));
  app.get("/readyz", async c => c.body(null, await ready() ? 204 : 503));
  app.get("/", c => c.html(index));
  app.get("/assets/*", serveStatic({ root: "apps/web/dist" }));
  app.all("/api/*", c => {
    const handler = active();
    return handler ? handler.fetch(c.req.raw) : c.body(null, 403);
  });
  return app;
}

export function serviceHost(value: string | undefined) {
  if (!value || !isIPv4(value) || !value.startsWith("10.") || value.startsWith("10.244.")) throw Error();
  return value;
}

async function main() {
  process.umask(0o077);
  if (process.getuid?.() !== 10001 || process.env.PGREPLICATION || process.env.NODE_PG_FORCE_NATIVE) throw Error();
  const revision = (await readFile("REVISION", "ascii")).trim();
  if (revision !== process.env.IRIS_REVISION) throw Error();
  const index = await readFile("apps/web/dist/index.html", "utf8");
  const pg = new Pool({
    host: serviceHost(process.env.IRIS_DATABASE_SERVICE_HOST), port: 5432, user: "iris", database: "iris",
    password: async () => {
      const value = await readFile("/run/iris/password", "utf8");
      if (!/^[!-~]{20,256}$/.test(value)) throw Error();
      return value;
    },
    application_name: "iris-resident", ssl: false, client_encoding: "UTF8", options: "-c search_path=iris,pg_temp",
    connectionTimeoutMillis: 5000, statement_timeout: 20_000, idle_in_transaction_session_timeout: 30_000,
    idleTimeoutMillis: 60_000, max: 6,
    async onConnect(client) {
      const check = await client.query(`SELECT 1 FROM pg_catalog.pg_roles r
        WHERE rolname = 'iris' AND current_user = rolname AND session_user = rolname AND current_database() = 'iris'
          AND inet_server_port() = 5432 AND rolcanlogin AND NOT (rolsuper OR rolcreaterole OR rolcreatedb
            OR rolreplication OR rolbypassrls) AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member = r.oid)`);
      if (check.rowCount !== 1) throw Error();
    },
  });
  const bridge = control(pg, revision, index);
  const stop = Promise.withResolvers<void>();
  const halt = () => stop.resolve();
  process.once("SIGINT", halt);
  process.once("SIGTERM", halt);
  pg.on("error", halt);
  pg.on("connect", client => client.on("error", halt));
  const local = createServer(bridge.attach);
  const app = residentApp(bridge.active, async () => {
    const result = await pg.query("SELECT 1 FROM iris_migrations WHERE version = $1", [schemaVersion]);
    return result.rowCount === 1 && local.listening;
  }, index);
  const web = createAdaptorServer({ fetch: app.fetch, overrideGlobalObjects: false });
  try {
    await migrateDatabase(pg);
    await unlink(socketPath).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    local.listen(socketPath);
    await once(local, "listening");
    web.listen(port, "127.0.0.1");
    await once(web, "listening");
    console.log("Iris ready", revision);
    await stop.promise;
  } finally {
    const closing = new Promise<void>(resolve => web.close(() => resolve()));
    local.close();
    await bridge.close();
    await closing;
    await pg.end();
  }
}

if (import.meta.main) {
  try { await main(); }
  catch { console.error("Iris resident startup or shutdown failed"); process.exitCode = 1; }
}
