import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import { createApp } from "../../apps/api/app.ts";
import { repair } from "../../apps/controller/repair.ts";
import { createHarnesses, harnessIds, isHarnessRequest, type Driver } from "../../packages/harness/index.ts";
import { reviewStore, type Review } from "../../packages/internal-git/review.ts";
import { persistentApprovals } from "../../packages/internal-git/persistent.ts";
import { createWorkspace } from "../../packages/internal-git/workspace.ts";
import { taskStore } from "../../packages/tasks/store.ts";
import { checkFixture, CleanupError } from "../ci/isolated.ts";
import type { ReviewRun, Start } from "./types.ts";

const ownerId = "local-owner";
const target = { repoId: 1, repo: "iris-lab/add", branch: "main" };
const workflowSha = createHash("sha1").update(readFileSync(new URL("../ci/isolated.ts", import.meta.url))).digest("hex");
const original = "export function add(a, b) {\n  return a - b;\n}\n";
type Workspace = ReturnType<typeof createWorkspace>;
type Work = { id: string; taskId: string; stop: AbortController; done: Promise<void>; stopping: boolean };

export function createSession(pool: Pool, check = checkFixture) {
  const store = taskStore(pool);
  const evidence = reviewStore(pool);
  const runs: ReviewRun[] = [];
  const reviews = new Map<string, { workspace: Workspace; ci: Review["ci"] }>();
  let active: Work | undefined;
  let closed = false;

  // This Hono instance is private to the local fixture session. It has no listener.
  const app = createApp({
    ownerId, store, enabledHarnesses: harnessIds.filter(id => id !== "ollama"), review: evidence.read,
    async authenticate() { return ownerId; },
    async authorize(c) {
      return c.ownerId === ownerId && c.taskId === active?.taskId
        && (!("runId" in c) || c.runId === active.id) && (!closed || c.operation === "cancel");
    },
  });
  async function post(path: string, data: object) {
    return (await app.request(path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
    })).status;
  }
  const latest = (taskId: string) => runs.find(run => run.taskId === taskId);
  const eligible = (taskId: string, id: string) => !closed && active?.taskId !== taskId
    && latest(taskId)?.id === id && reviews.has(id);
  const approvals = persistentApprovals(pool, {
    async current(draft) {
      const run = await store.getRun(draft);
      const saved = await evidence.read(draft);
      const review = reviews.get(draft.runId);
      if (!run || !saved || !review || !eligible(draft.taskId, draft.runId)) return;
      const { baseSha, headSha, patch } = review.workspace.review(draft.sha);
      if (patch !== latest(draft.taskId)?.patch || patch !== saved.patch) return;
      return { run, headSha, target: { ...target, baseSha }, ci: saved.ci };
    },
    async canWrite(draft) {
      return draft.ownerId === ownerId && eligible(draft.taskId, draft.runId);
    },
  });

  async function discard(id: string) {
    await approvals.cancel(id, ownerId);
    reviews.get(id)?.workspace.close();
    reviews.delete(id);
  }

  async function approve(id: string, headSha: string, ciRunId: string) {
    try {
      const run = runs.find(r => r.id === id);
      const ci = reviews.get(id)?.ci;
      const last = run?.checks.at(-1);
      if (!run || !ci || !last?.success || !eligible(run.taskId, id) || run.state !== "succeeded"
          || run.approved || headSha !== run.headSha || ciRunId !== ci.runId) return false;
      if (!await approvals.register(id, {
        ...target, ownerId, taskId: run.taskId, runId: id, baseSha: run.baseSha, sha: headSha,
        attempt: last.attempt, ciRunId, ciJobId: ci.jobId, workflowSha, tests: ci.tests,
      })) return false;
      if (!await approvals.consume(id, ownerId) || !eligible(run.taskId, id)) return false;
      reviews.get(id)!.workspace.close();
      reviews.delete(id);
      run.approved = true;
      return true;
    } catch { return false; }
  }

  async function runFixture(run: ReviewRun, work: Work, workspace: Workspace) {
    const ref = { ownerId, taskId: run.taskId, runId: run.id };
    const { signal } = work.stop;
    let source = original;
    let head = workspace.baseSha;
    let slot: string | undefined;
    let pending: ReturnType<typeof checkFixture> | undefined;
    const driver: Driver = {
      billing: "offline",
      async run({ sha }) {
        const expression = run.scenario === "retry" && sha === workspace.baseSha ? "a * b" : "a + b";
        return { kind: "replacement", text: original.replace("a - b", expression) };
      },
    };
    try {
      const result = await repair(ref, {
        signal, deadline: Date.now() + 120_000, store,
        harnesses: createHarnesses({ "codex-acp": driver, "kiro-cli": driver, "kiro-crew": driver }),
        async authorize(a, s) {
          return !closed && active === work && !s.aborted && a.ownerId === ownerId
            && a.runId === run.id && a.taskId === run.taskId;
        },
        async create(a) {
          if (slot || a.sha !== head) throw Error();
          return slot = randomUUID();
        },
        async current(_a, uid, s) { return slot === uid && !s.aborted; },
        async remove(_a, uid) {
          // The controller can stop waiting for work before Docker's cleanup finishes.
          try { await pending; } catch (error) {
            if (error instanceof CleanupError) throw error;
          }
          if (slot !== uid) throw Error();
          slot = undefined;
        },
        async check(a, uid, s) {
          if (slot !== uid || s.aborted || a.sha !== head) throw Error();
          pending = check(a.sha, source, s);
          const { sha, runId, tests, passed, status, exit } = await pending;
          if (s.aborted || slot !== uid || sha !== a.sha || typeof runId !== "string"
              || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId) || tests !== 2
              || !Number.isInteger(passed) || passed < 0 || passed > tests
              || status !== (passed === tests ? "passed" : "failed") || exit !== 0) throw Error();
          run.checks.push({ sha, runId, tests, passed, attempt: a.attempt, success: status === "passed" });
          // A clean container exit only confirms that grading was possible.
          return { sha, runId, tests, passed, status, exit: status === "failed" ? 1 : 0 };
        },
        async apply(a, uid, proposal, s) {
          if (s.aborted || slot !== uid || proposal.kind !== "replacement") throw Error();
          head = workspace.commit(a.sha, proposal.text);
          source = proposal.text;
          return head;
        },
      });
      const last = run.checks.at(-1);
      if (result === "succeeded" && last?.success && last.sha === head && !closed) {
        const review = workspace.review(head);
        const ci: Review["ci"] = {
          sha: head, runId: last.runId, jobId: randomUUID(), workflowSha, conclusion: "success",
          exit: 0, tests: last.tests, passed: last.passed,
        };
        if (!await evidence.record({ ...ref, attempt: last.attempt, baseSha: review.baseSha, sha: head,
          patch: review.patch, ci })) throw Error();
        // Only publish the review after it survives the API's owner and revision checks.
        const response = await app.request("/tasks/" + run.taskId + "/runs/" + run.id + "/review");
        if (!response.ok) throw Error();
        const verified = await response.json() as Omit<Review, "ownerId">;
        if (closed || verified.patch !== review.patch || verified.sha !== head || verified.ci.runId !== last.runId
            || verified.ci.jobId !== ci.jobId || verified.ci.workflowSha !== workflowSha) throw Error();
        reviews.set(run.id, { workspace, ci });
        Object.assign(run, review, { state: "succeeded" });
      } else if (result === "cleanup_failed") {
        run.state = "failed";
      } else {
        // The API may win before the controller can claim the queued Run.
        const cancelled = result === "cancelled" || signal.aborted || (await store.getRun(ref))?.state === "cancelled";
        run.state = cancelled ? "cancelled" : "failed";
      }
    } catch {
      run.state = signal.aborted ? "cancelled" : "failed";
    } finally {
      try { await pending; } catch (error) {
        if (error instanceof CleanupError) run.state = "failed";
      }
      if (!reviews.has(run.id)) {
        try { workspace.close(); } catch { run.state = "failed"; }
      }
      run.endedAt = Date.now();
    }
  }

  async function begin(input: Start, sample: boolean): Promise<string | undefined> {
    if (closed || active || runs.length >= 20 || (sample && runs.length > 0) || !input || typeof input !== "object"
        || Object.keys(input).some(k => !["harness", "instruction", "scenario", "taskId"].includes(k))) return;
    const { harness, instruction, scenario, taskId = randomUUID() } = input;
    if (harness === "ollama" || !isHarnessRequest({ harness, instruction }) || !["direct", "retry"].includes(scenario)) return;
    const previous = latest(taskId);
    if (input.taskId !== undefined && !previous) return;
    const id = randomUUID();
    const done = Promise.withResolvers<void>();
    const work: Work = { id, taskId, stop: new AbortController(), done: done.promise, stopping: false };
    active = work; // Reserve synchronously, including while the API inserts the Task and Run.
    let workspace: Workspace | undefined;
    let launched = false;
    function release() { active = undefined; done.resolve(); }
    try {
      workspace = createWorkspace();
      const { baseSha } = workspace;
      if (!previous && await post("/tasks", { taskId }) !== 201) return;
      if (closed || await post("/tasks/" + taskId + "/runs", { runId: id, baseSha, harness, instruction }) !== 201) return;
      if (closed) { await post("/tasks/" + taskId + "/runs/" + id + "/cancel", {}); return; }
      if (previous) await discard(previous.id);
      const title = previous?.title ?? Array.from(instruction.trim().replace(/\s+/gu, " ")).slice(0, 60).join("");
      const run: ReviewRun = {
        id, taskId, title, instruction, sample: previous?.sample ?? sample, harness, scenario,
        startedAt: Date.now(), state: "running", baseSha, checks: [], approved: false,
      };
      runs.unshift(run);
      launched = true;
      void runFixture(run, work, workspace).finally(release);
      return id;
    } catch { return; }
    finally {
      if (!launched) {
        try { workspace?.close(); } catch { /* No successful Run to expose. */ }
        release();
      }
    }
  }

  function start(input: Start) { return begin(input, false); }

  // Only server startup can mark a Task as the translatable sample.
  function startSample() {
    return begin({ harness: "codex-acp", instruction: "加算関数の不具合を修正", scenario: "direct" }, true);
  }

  async function cancel(id: string) {
    const work = active;
    if (!work || work.id !== id || work.stopping || closed) return false;
    work.stopping = true;
    try {
      const status = await post("/tasks/" + work.taskId + "/runs/" + id + "/cancel", {});
      if (status !== 204) return false;
      work.stop.abort();
      await work.done;
      return true;
    } catch { return false; }
    finally { work.stopping = false; }
  }

  async function close() {
    closed = true;
    const work = active;
    work?.stop.abort();
    await work?.done;
    for (const id of reviews.keys()) {
      try { await discard(id); } catch { /* Continue closing independent workspaces. */ }
    }
  }

  return { list: () => structuredClone(runs), start, startSample, cancel, approve, close };
}
