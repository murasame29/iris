import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createAdaptorServer } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Pool } from "pg";
import { withFlowersDatabase } from "../flowers/database.ts";
import { withTestDatabase } from "../../packages/tasks/test-database.ts";
import { flowersRuntime, context } from "../flowers/runtime.ts";
import { host, localApp, port } from "./http.ts";
import { liveSession } from "./live.ts";
import { createSession } from "./session.ts";

type Live = { resident?: boolean; persistent?: boolean; context?: string; names: string[]; kiro: boolean; signal: AbortSignal };
export async function withDemo(use: (origin: string) => Promise<void>, live?: Live) {
  if (live?.resident) {
    const { withResident } = await import("../../apps/resident/connect.ts");
    return withResident(use, live);
  }
  const root = "apps/web/dist";
  const index = await readFile(root + "/index.html", "utf8");
  async function serve(pool: Pool, lifetime: AbortSignal) {
    const session = live ? await liveSession(pool, live.names, live.kiro, lifetime, undefined,
      live.context !== undefined ? flowersRuntime(live.context) : undefined, live.persistent) : createSession(pool);
    const launch = live ? randomBytes(32).toString("hex") : undefined;
    const app = localApp(session, index, launch);
    app.get("/assets/*", serveStatic({ root }));
    const server = createAdaptorServer({ fetch: app.fetch, overrideGlobalObjects: false });
    try {
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
      if ("startSample" in session && !await session.startSample()) throw Error("初回の検証を開始できませんでした。");
      lifetime.throwIfAborted();
      const ended = Promise.withResolvers<void>();
      const stop = () => ended.resolve();
      lifetime.addEventListener("abort", stop, { once: true });
      try {
        await Promise.race([use("http://" + host + (launch ? "#session=" + launch : "")), ended.promise]);
      } finally { lifetime.removeEventListener("abort", stop); }
    } finally {
      const stopped = new Promise<void>(resolve => server.close(() => resolve()));
      try { await session.close(); }
      finally { await stopped; }
    }
  }
  if (live?.persistent) {
    if (live.context !== context) throw Error("Expected --context admin@flowers");
    await withFlowersDatabase(live.context, live.signal, serve);
  } else {
    await withTestDatabase(pool => serve(pool, live?.signal ?? new AbortController().signal));
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const stop = new AbortController();
  const done = Promise.withResolvers<void>();
  function end() { stop.abort(); done.resolve(); }
  process.once("SIGINT", end);
  process.once("SIGTERM", end);
  let live: Live | undefined;
  if (args.length) {
    const flag = "--kiro-included-credits";
    const mode = args.shift();
    const cluster = args[0] === "--context" ? args.splice(0, 2) : undefined;
    if (cluster && cluster[1] !== context) throw Error("Expected --context admin@flowers");
    const names = args.filter(a => a !== flag);
    const persistent = mode === "--flowers";
    if ((persistent ? !cluster : mode !== "--github") || !names.length || args.length - names.length > 1) {
      throw Error("Expected --github or --flowers --context admin@flowers followed by owner/repo [owner/repo ...] [--kiro-included-credits]");
    }
    live = { persistent, context: cluster?.[1], names, kiro: args.includes(flag), signal: stop.signal };
  }
  await withDemo(async origin => {
    const label = live ? "公開 GitHub・起動 URL は本人用です。共有しないでください。" : "固定課題・モデル未接続";
    console.log("Iris  " + (live?.persistent ? "flowers · PostgreSQL  " : live?.context ? "flowers  " : "") + label + "  Ctrl+C で終了\n" + origin);
    await done.promise;
  }, live);
}
