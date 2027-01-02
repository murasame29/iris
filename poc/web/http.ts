import { randomBytes, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import { isHarnessRequest } from "../../packages/harness/index.ts";
import type { Start, ReviewRun, LiveConfig, LiveStart } from "./types.ts";

type Viewer = {
  list(signal: AbortSignal): ReviewRun[] | Promise<ReviewRun[] | undefined>;
  cancel(id: string): Promise<boolean>;
  approve(id: string, headSha: string, ciRunId: string): Promise<boolean>;
};

type Service = Viewer & { start(input: Start): Promise<string | undefined> };
export type LiveService = Viewer & {
  config: LiveConfig;
  start(input: LiveStart): Promise<string | undefined>;
};

export const port = 4317;
export const host = "127.0.0.1:" + port;
const key = "iris_local";
const identifier = (s: unknown): s is string => typeof s === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(s);

function input(data: Record<string, unknown>): Start | undefined {
  if (Object.hasOwn(data, "sample")) return;
  const { taskId, scenario, ...request } = data;
  if (!isHarnessRequest(request) || request.harness === "ollama" || (scenario !== "direct" && scenario !== "retry")
      || (taskId !== undefined && !identifier(taskId))) return;
  return { ...request, scenario, taskId };
}

function liveInput(data: Record<string, unknown>): LiveStart | undefined {
  const { repoId, baseSha, path, taskId, ...request } = data;
  if (!isHarnessRequest(request) || (request.harness !== "kiro-cli" && request.harness !== "ollama")
      || (taskId !== undefined && !identifier(taskId)) || typeof repoId !== "number" || !Number.isSafeInteger(repoId)
      || repoId <= 0 || typeof baseSha !== "string" || !/^[0-9a-f]{40}$/.test(baseSha)
      || typeof path !== "string" || !path || path.length > 240) return;
  return { harness: request.harness, instruction: request.instruction, repoId, path, baseSha, taskId };
}

// Live mode requires the random launch capability even on loopback. It is sent
// in the URL fragment, cleared by the client and exchanged once for an HTTP-only cookie.
export function localApp(service: Service | LiveService, index: string, launch?: string) {
  if ("config" in service ? !launch || !/^[a-f0-9]{64}$/.test(launch) : launch !== undefined) {
    throw Error("Invalid session configuration");
  }
  const app = new Hono();
  const secret = randomBytes(32).toString("hex");
  app.onError((_e, c) => c.json({ error: "unavailable" }, 503));
  app.use("*", async (c, next) => {
    const origin = c.req.header("Origin");
    if (c.req.header("Host") !== host || (origin && origin !== "http://" + host)
        || (c.req.method !== "GET" && origin !== "http://" + host)) return c.body(null, 403);
    c.header("Cache-Control", "no-store");
    c.header("Content-Security-Policy", "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cross-Origin-Resource-Policy", "same-origin");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });
  app.get("/", c => {
    if (!("config" in service)) setCookie(c, key, secret, { path: "/api", httpOnly: true, sameSite: "Strict" });
    return c.html(index);
  });
  app.post("/api/session", c => {
    const header = c.req.header("Authorization");
    if (!launch || !header || !/^Bearer [a-f0-9]{64}$/.test(header)
        || !timingSafeEqual(Buffer.from(header.slice(7)), Buffer.from(launch))) return c.body(null, 403);
    launch = undefined;
    setCookie(c, key, secret, { path: "/api", httpOnly: true, sameSite: "Strict" });
    return c.body(null, 204);
  });
  app.use("/api/*", async (c, next) => {
    if (getCookie(c, key) !== secret) return c.body(null, 403);
    await next();
  });
  // Only the local viewer can read the session's original instructions.
  app.get("/api/config", c => c.json("config" in service ? service.config : { mode: "fixture" }));
  app.get("/api/runs", async c => {
    const runs = await service.list(c.req.raw.signal);
    return runs ? c.json(runs) : c.body(null, 403);
  });
  app.use("/api/*", bodyLimit({ maxSize: 16384, onError: c => c.body(null, 413) }));
  app.use("/api/*", async (c, next) => {
    if (c.req.method !== "POST" || c.req.header("Content-Type") !== "application/json") return c.body(null, 400);
    const data = await c.req.json().catch(() => null);
    if (!data || typeof data !== "object" || Array.isArray(data)) return c.body(null, 400);
    await next();
  });
  app.post("/api/runs", async c => {
    if ("config" in service) {
      const request = liveInput(await c.req.json());
      if (!request) return c.body(null, 400);
      const id = await service.start(request);
      return id ? c.json({ id }, 201) : c.body(null, 409);
    }
    const request = input(await c.req.json());
    if (!request) return c.body(null, 400);
    const id = await service.start(request);
    return id ? c.json({ id }, 201) : c.body(null, 409);
  });
  app.post("/api/runs/:id/cancel", async c => {
    const id = c.req.param("id");
    if (!identifier(id) || Object.keys(await c.req.json()).length) return c.body(null, 400);
    return c.body(null, await service.cancel(id) ? 204 : 409);
  });
  app.post("/api/runs/:id/approve", async c => {
    const id = c.req.param("id");
    const { headSha, ciRunId, ...extra } = await c.req.json<Record<string, unknown>>();
    if (!identifier(id) || typeof headSha !== "string" || !/^[a-f0-9]{40}$/.test(headSha)
        || !identifier(ciRunId) || Object.keys(extra).length) return c.body(null, 400);
    return c.body(null, await service.approve(id, headSha, ciRunId) ? 204 : 409);
  });
  return app;
}
