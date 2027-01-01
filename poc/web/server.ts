import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createAdaptorServer } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { withTestDatabase } from "../../packages/tasks/test-database.ts";
import { host, localApp, port } from "./http.ts";
import { createSession } from "./session.ts";

export async function withDemo(use: (origin: string) => Promise<void>) {
  const root = "apps/web/dist";
  const index = await readFile(root + "/index.html", "utf8");
  await withTestDatabase(async pool => {
    const session = createSession(pool);
    const app = localApp(session, index);
    app.get("/assets/*", serveStatic({ root }));
    const server = createAdaptorServer({ fetch: app.fetch, overrideGlobalObjects: false });
    try {
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
      const id = await session.start({ harness: "codex-acp", instruction: "加算関数の不具合を修正", scenario: "direct" });
      if (!id) throw Error("初回の検証を開始できませんでした。");
      await use("http://" + host);
    } finally {
      const stopped = new Promise<void>(resolve => server.close(() => resolve()));
      await session.close();
      await stopped;
    }
  });
}

if (import.meta.main) {
  const done = Promise.withResolvers<void>();
  process.once("SIGINT", done.resolve);
  process.once("SIGTERM", done.resolve);
  await withDemo(async origin => {
    console.log("Iris  " + origin + "  固定課題・モデル未接続  Ctrl+C で終了");
    await done.promise;
  });
}
