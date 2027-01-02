import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createAdaptorServer } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { withTestDatabase } from "../../packages/tasks/test-database.ts";
import { host, localApp, port } from "./http.ts";
import { liveSession } from "./live.ts";
import { createSession } from "./session.ts";

type Live = { names: string[]; kiro: boolean; signal: AbortSignal };
export async function withDemo(use: (origin: string) => Promise<void>, live?: Live) {
  const root = "apps/web/dist";
  const index = await readFile(root + "/index.html", "utf8");
  await withTestDatabase(async pool => {
    const session = live ? await liveSession(pool, live.names, live.kiro, live.signal) : createSession(pool);
    const launch = live ? randomBytes(32).toString("hex") : undefined;
    const app = localApp(session, index, launch);
    app.get("/assets/*", serveStatic({ root }));
    const server = createAdaptorServer({ fetch: app.fetch, overrideGlobalObjects: false });
    try {
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
      if ("startSample" in session && !await session.startSample()) throw Error("初回の検証を開始できませんでした。");
      await use("http://" + host + (launch ? "#session=" + launch : ""));
    } finally {
      const stopped = new Promise<void>(resolve => server.close(() => resolve()));
      await session.close();
      await stopped;
    }
  });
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
    const names = args.filter(a => a !== flag);
    if (mode !== "--github" || !names.length || args.length - names.length > 1) {
      throw Error("Expected --github owner/repo [owner/repo ...] [--kiro-included-credits]");
    }
    live = { names, kiro: args.includes(flag), signal: stop.signal };
  }
  await withDemo(async origin => {
    const label = live ? "公開 GitHub・起動 URL は本人用です。共有しないでください。" : "固定課題・モデル未接続";
    console.log("Iris  " + label + "  Ctrl+C で終了\n" + origin);
    await done.promise;
  }, live);
}
