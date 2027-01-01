import { Hono } from "hono";
import { runEvents } from "./events.ts";
import { isReview, type Review } from "../../packages/internal-git/review.ts";
import { isHarnessId, isHarnessRequest, type HarnessId, type HarnessRequest } from "../../packages/harness/index.ts";
import type { taskStore, TaskRef, RunRef } from "../../packages/tasks/store.ts";

type Store = Pick<ReturnType<typeof taskStore>, "createTask" | "getTask" | "createRun" | "getRun" | "cancel">;
type Check = (TaskRef & { operation: "createTask" | "getTask" })
  | (RunRef & { operation: "createRun"; baseSha: string; harness?: HarnessId })
  | (RunRef & { operation: "getRun" | "cancel" });

export type Options = {
  ownerId: string;
  enabledHarnesses?: readonly HarnessId[];
  store: Store;
  review?(ref: RunRef): Promise<Review | undefined>;
  authenticate(request: Request): Promise<string | undefined>;
  authorize(check: Check): Promise<boolean>;
};

const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v);
const commit = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{40}$/.test(v);
const states = new Set(["queued", "running", "retryable", "succeeded", "failed", "cancelled"]);

// Limit bytes actually read, including requests with no Content-Length.
async function body(request: Request, keys: string[], extra?: string[]): Promise<Record<string, unknown> | undefined> {
  if (!request.body || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? "")) return;
  const reader = request.body.getReader();
  const data = new Uint8Array(extra ? 16_384 : 1024);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > data.length) {
        void reader.cancel().catch(() => {});
        return;
      }
      data.set(value, size);
      size += value.length;
    }
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, size)));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
        || !keys.every(key => Object.hasOwn(parsed, key))) return;
    const count = Object.keys(parsed).length;
    if (count === keys.length && size <= 1024) return parsed;
    if (extra && count === keys.length + extra.length && extra.every(key => Object.hasOwn(parsed, key))) return parsed;
  } catch {
    return;
  } finally {
    reader.releaseLock();
  }
}

export function createApp({ ownerId, store, authenticate, authorize, review, enabledHarnesses = [] }: Options) {
  if (!id(ownerId) || typeof authenticate !== "function" || typeof authorize !== "function"
      || (review !== undefined && typeof review !== "function")
      || !Array.isArray(enabledHarnesses) || !enabledHarnesses.every(isHarnessId)) {
    throw new Error("Invalid API configuration");
  }
  const enabled = new Set(enabledHarnesses);
  const app = new Hono();
  const events = runEvents();

  async function mayRead(ref: RunRef) {
    try {
      if (await authorize({ operation: "getRun", ...ref }) === true) return true;
    } catch (error) {
      events.revoke(ref);
      throw error;
    }
    events.revoke(ref);
    return false;
  }

  async function snapshot(ref: RunRef) {
    const run = await store.getRun(ref);
    const { ownerId, taskId, runId } = ref;
    if (run?.ownerId !== ownerId || run.taskId !== taskId || run.runId !== runId) return;
    const { baseSha, state, attempt, sha, harness } = run;
    if (!commit(baseSha) || !states.has(state) || (harness !== undefined && !isHarnessId(harness))
        || (attempt !== null && ![0, 1, 2].includes(attempt))
        || (sha !== null && !commit(sha))) throw new Error("Invalid Run");
    return { taskId, runId, baseSha, state, attempt, sha, harness };
  }

  app.onError((_error, c) => c.json({ error: "unavailable" }, 503));
  app.notFound(c => c.json({ error: "not_found" }, 404));
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (new URL(c.req.url).search) return c.json({ error: "invalid" }, 400);
    await next();
  });

  // Unlike a single JSON response, SSE authenticates each read and each delivery.
  app.get("/tasks/:taskId/runs/:runId/events", async c => {
    if (c.req.method !== "GET") return c.body(null, 405);
    const { taskId, runId } = c.req.param();
    if (!id(taskId) || !id(runId)) return c.json({ error: "invalid" }, 400);
    const ref = { ownerId, taskId, runId };
    return events.open(c.req.raw, ref,
      async request => await authenticate(request) === ownerId && !request.signal.aborted && await mayRead(ref),
      () => snapshot(ref));
  });

  app.use("*", async (c, next) => {
    const actor = await authenticate(c.req.raw);
    if (!actor) return c.json({ error: "unauthenticated" }, 401);
    if (actor !== ownerId) return c.json({ error: "forbidden" }, 403);
    await next();
  });

  app.post("/tasks", async c => {
    const taskId = (await body(c.req.raw, ["taskId"]))?.taskId;
    if (!id(taskId)) return c.json({ error: "invalid" }, 400);
    if (await authorize({ operation: "createTask", ownerId, taskId }) !== true) return c.json({ error: "forbidden" }, 403);
    if (!await store.createTask(ownerId, taskId)) return c.json({ error: "conflict" }, 409);
    return c.json({ taskId }, 201);
  });

  app.get("/tasks/:taskId", async c => {
    const taskId = c.req.param("taskId");
    if (!id(taskId)) return c.json({ error: "invalid" }, 400);
    if (await authorize({ operation: "getTask", ownerId, taskId }) !== true) return c.json({ error: "forbidden" }, 403);
    const task = await store.getTask(ownerId, taskId);
    if (task?.ownerId !== ownerId || task.taskId !== taskId) return c.notFound();
    return c.json({ taskId });
  });

  app.post("/tasks/:taskId/runs", async c => {
    const taskId = c.req.param("taskId");
    const payload = await body(c.req.raw, ["runId", "baseSha"], ["harness", "instruction"]);
    if (!payload) return c.json({ error: "invalid" }, 400);
    const { runId, baseSha, ...selection } = payload;
    if (!id(taskId) || !id(runId) || !commit(baseSha)) return c.json({ error: "invalid" }, 400);
    let request: HarnessRequest | undefined;
    if (Object.hasOwn(selection, "harness")) {
      if (!isHarnessRequest(selection)) return c.json({ error: "invalid" }, 400);
      if (!enabled.has(selection.harness)) return c.json({ error: "forbidden" }, 403);
      request = selection;
    }
    const ref = { ownerId, taskId, runId };
    const metadata = request ? { harness: request.harness } : {};
    if (await authorize({ operation: "createRun", ...ref, baseSha, ...metadata }) !== true) {
      return c.json({ error: "forbidden" }, 403);
    }
    if (!await store.createRun(ref, baseSha, request)) return c.json({ error: "conflict" }, 409);
    return c.json({ taskId, runId, baseSha, ...metadata }, 201);
  });

  app.get("/tasks/:taskId/runs/:runId", async c => {
    const { taskId, runId } = c.req.param();
    if (!id(taskId) || !id(runId)) return c.json({ error: "invalid" }, 400);
    const ref = { ownerId, taskId, runId };
    if (!await mayRead(ref)) return c.json({ error: "forbidden" }, 403);
    const run = await snapshot(ref);
    return run ? c.json(run) : c.notFound();
  });

  app.get("/tasks/:taskId/runs/:runId/review", async c => {
    if (c.req.method !== "GET") return c.body(null, 405);
    const { taskId, runId } = c.req.param();
    if (!id(taskId) || !id(runId)) return c.json({ error: "invalid" }, 400);
    if (!review) return c.notFound();
    const ref = Object.freeze({ ownerId, taskId, runId });
    const { signal } = c.req.raw;
    if (signal.aborted || !await mayRead(ref)) return c.json({ error: "forbidden" }, 403);
    const first = await snapshot(ref);
    if (first?.state !== "succeeded" || !first.attempt || !first.sha || first.sha === first.baseSha
        || /^0+$/.test(first.baseSha) || /^0+$/.test(first.sha) || signal.aborted) return c.notFound();

    const record = await review(ref);
    if (signal.aborted) return c.json({ error: "forbidden" }, 403);
    if (!isReview(record) || record.ownerId !== ownerId || record.taskId !== taskId || record.runId !== runId
        || record.attempt !== first.attempt || record.baseSha !== first.baseSha || record.sha !== first.sha) {
      return c.notFound();
    }
    // Capture only the validated public fields before the next asynchronous lookup.
    const { baseSha, sha, attempt, patch, ci } = record;
    const data = { taskId, runId, baseSha, sha, attempt, patch, ci: {
      sha: ci.sha, runId: ci.runId, jobId: ci.jobId, workflowSha: ci.workflowSha,
      tests: ci.tests, passed: ci.passed, exit: ci.exit, conclusion: ci.conclusion,
    } };
    const now = await snapshot(ref);
    if (now?.state !== "succeeded" || now.attempt !== attempt || now.baseSha !== baseSha || now.sha !== sha) {
      return c.notFound();
    }
    const actor = await authenticate(c.req.raw);
    if (!actor) return c.json({ error: "unauthenticated" }, 401);
    if (actor !== ownerId || signal.aborted) return c.json({ error: "forbidden" }, 403);
    if (!await mayRead(ref) || signal.aborted) return c.json({ error: "forbidden" }, 403);
    return c.json(data);
  });

  app.post("/tasks/:taskId/runs/:runId/cancel", async c => {
    const { taskId, runId } = c.req.param();
    if (!id(taskId) || !id(runId) || !await body(c.req.raw, [])) return c.json({ error: "invalid" }, 400);
    const ref = { ownerId, taskId, runId };
    if (await authorize({ operation: "cancel", ...ref }) !== true) return c.json({ error: "forbidden" }, 403);
    if (!await store.cancel(ref)) return c.json({ error: "conflict" }, 409);
    return c.body(null, 204);
  });

  return app;
}
