import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import { execute, type Adapter } from "../../apps/controller/run.ts";
import { createHarnesses, isHarnessRequest, type Input, type Proposal } from "../../packages/harness/index.ts";
import { validId } from "../../packages/internal-git/draft.ts";
import { persistentApprovals } from "../../packages/internal-git/persistent.ts";
import { openRepository } from "../../packages/internal-git/repository.ts";
import { reviewStore, type Review } from "../../packages/internal-git/review.ts";
import { githubCatalog, type Repository } from "../../packages/repositories/github.ts";
import { taskStore, type RunRef } from "../../packages/tasks/store.ts";
import { checkSource, CleanupError } from "../ci/isolated.ts";
import { kiroEditor } from "../harness/kiro-edit.ts";
import { ollamaEditor } from "../harness/ollama-edit.ts";
import type { LiveConfig, LiveStart, ReviewRun } from "./types.ts";

type Workspace = Awaited<ReturnType<typeof openRepository>>;
type Work = { ref: RunRef; stop: AbortController; done: Promise<void> };
const workflowSha = createHash("sha1").update(readFileSync(new URL("../ci/isolated.ts", import.meta.url))).digest("hex");
const target = (r: Repository) => ({ repoId: r.id, repo: r.name, branch: r.branch, baseSha: r.sha });

export async function liveSession(pool: Pool, names: string[], kiro: boolean, signal: AbortSignal,
  deps = { catalog: githubCatalog(names), open: openRepository, check: checkSource, kiro: kiroEditor, ollama: ollamaEditor }) {
  const store = taskStore(pool);
  const evidence = reviewStore(pool);
  const shutdown = new AbortController();
  const lifetime = AbortSignal.any([signal, shutdown.signal]);
  const repos = await deps.catalog.list(lifetime);
  const ownerId = repos[0]?.ownerId;
  if (!ownerId || repos.some(r => r.ownerId !== ownerId)) throw Error("No verified public repositories");
  const config: LiveConfig = { mode: "github", repositories: [], models: kiro ? ["ollama", "kiro-cli"] : ["ollama"] };
  for (const repo of repos) {
    const { id, name, branch, sha } = repo;
    const workspace = await deps.open(repo, lifetime);
    try {
      if (!workspace.files.length || !await deps.catalog.current(repo, lifetime)) throw Error("Repository changed");
      config.repositories.push({ id, name, branch, sha, files: [...workspace.files] });
    } finally { workspace.close(); }
  }
  lifetime.throwIfAborted();
  const runs: ReviewRun[] = [];
  const reviews = new Map<string, { workspace: Workspace; repo: Repository; ci: Review["ci"] }>();
  let active: Work | undefined;
  const latest = (taskId: string) => runs.find(r => r.taskId === taskId);
  const eligible = (taskId: string, id: string) => !lifetime.aborted && active?.ref.taskId !== taskId
    && latest(taskId)?.id === id && reviews.has(id);
  const approvals = persistentApprovals(pool, {
    async current(draft) {
      const review = reviews.get(draft.runId);
      if (!review || !eligible(draft.taskId, draft.runId) || !await deps.catalog.current(review.repo, lifetime)) return;
      const run = await store.getRun(draft);
      const saved = await evidence.read(draft);
      if (!run || !saved || !eligible(draft.taskId, draft.runId)) return;
      const { baseSha, headSha, patch } = review.workspace.review(draft.sha);
      if (baseSha !== review.repo.sha || saved.patch !== patch || latest(draft.taskId)?.patch !== patch) return;
      return { run, headSha, target: target(review.repo), ci: saved.ci };
    },
    async canWrite(draft) {
      const review = reviews.get(draft.runId);
      return !!review?.repo.canPush && draft.ownerId === ownerId && eligible(draft.taskId, draft.runId)
        && await deps.catalog.current(review.repo, lifetime);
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
      const review = reviews.get(id);
      if (!run || !review || !eligible(run.taskId, id) || run.state !== "succeeded" || run.approved
          || run.headSha !== headSha || ciRunId !== review.ci.runId || !review.repo.canPush) return false;
      const { ci, repo } = review;
      if (!await approvals.register(id, { ...target(repo), ownerId, taskId: run.taskId, runId: id,
        attempt: 1, sha: headSha, ciRunId, ciJobId: ci.jobId, workflowSha, tests: ci.tests })) return false;
      if (!await approvals.consume(id, ownerId) || !eligible(run.taskId, id)) return false;
      // Local acknowledgment only. No push, remote branch creation or PR.
      review.workspace.close();
      reviews.delete(id);
      run.approved = true;
      return true;
    } catch { return false; }
  }

  async function perform(run: ReviewRun, work: Work, repo: Repository, path: string) {
    const { ref } = work;
    const stop = AbortSignal.any([lifetime, work.stop.signal]);
    const deadline = Date.now() + 240_000;
    let workspace: Workspace | undefined;
    let head = repo.sha;
    let slot: string | undefined;
    let pending: ReturnType<Adapter["execute"]> | undefined;
    let model: Promise<Proposal> | undefined;
    let denied = false;
    async function access(s: AbortSignal) {
      if (s.aborted || stop.aborted || active !== work) return false;
      const ok = await deps.catalog.current(repo, s);
      if (!ok && !s.aborted) denied = true;
      return ok && !s.aborted && !denied && !stop.aborted && active === work;
    }

    // Attempt 0 generates exactly one change. Attempt 1 grades that commit without calling a model.
    const step: Adapter["execute"] = async (a, uid, s) => {
      async function current(until: AbortSignal) {
        const row = await store.getRun(ref);
        return !until.aborted && !stop.aborted && !denied && active === work && slot === uid
          && row?.state === "running" && row.attempt === a.attempt && row.sha === a.sha && row.baseSha === repo.sha;
      }
      const authorized = async (until: AbortSignal) => await access(until) && await current(until);
      if (!await current(s) || a.sha !== head) return false;
      if (a.attempt === 0) {
        workspace = await deps.open(repo, s);
        s.throwIfAborted();
        const file = { path, source: workspace.read(path) };
        const request = await store.getRequest(ref);
        if (!request || request.harness !== run.harness || request.instruction !== run.instruction) return false;
        run.phase = "model";
        const driver = (request.harness === "kiro-cli" ? deps.kiro : deps.ollama)(file, authorized);
        const harnesses = createHarnesses({ [request.harness]: {
          billing: driver.billing, run: (input: Input) => model = driver.run(input),
        } });
        const result = await harnesses.dispatch({ request, sandboxUid: uid, sha: a.sha, signal: s, deadline }, {
          current,
          grantIncluded: async id => kiro && id === "kiro-cli",
          async accept(edit, until) {
            if (edit.kind !== "replacement" || !workspace || !await authorized(until)) return false;
            head = workspace.commit(a.sha, path, edit.text);
            return head !== a.sha;
          },
        });
        return result === "accepted" ? "proposed" : false;
      }
      if (!workspace || a.attempt !== 1 || head === repo.sha) return false;
      const verified = workspace.review(head);
      if (verified.headSha !== a.sha || verified.baseSha !== repo.sha) return false;
      const { sha, runId, tests, passed, status, exit } = await deps.check(head, path, workspace.read(path), s);
      if (!await current(s) || sha !== a.sha || !validId(runId) || tests !== 2 || exit !== 0
          || !Number.isInteger(passed) || passed < 0 || passed > tests
          || status !== (passed === tests ? "passed" : "failed")) return false;
      run.checks.push({ sha, runId, tests, passed, success: status === "passed", attempt: 1 });
      return status === "passed";
    };
    const sandbox: Adapter = {
      async create(a) {
        if (slot || a.sha !== head) throw Error();
        return slot = randomUUID();
      },
      execute(a, uid, s) { return pending = step(a, uid, s); },
      async remove(_a, uid) {
        // Both controller and dispatcher can return early on abort. Drain the underlying operations.
        try { await pending; } catch (error) { if (error instanceof CleanupError) throw error; }
        await model?.catch(() => {});
        if (uid !== slot) throw Error();
        slot = undefined;
      },
    };
    const attempt = (n: number) => execute({ ...ref, attempt: n, sha: head }, {
      signal: stop, deadline, store, sandbox, accessTimeoutMs: 15_000, authorize: (_a, s) => access(s),
    });
    try {
      const proposed = await attempt(0);
      if (proposed !== "retryable" || !workspace || head === repo.sha || stop.aborted) throw Error();
      run.phase = "check";
      const result = await attempt(1);
      const last = run.checks.at(-1);
      if (result !== "succeeded" || !last?.success || last.sha !== head || stop.aborted) throw Error();
      run.phase = "review";
      const review = workspace.review(head);
      const ci: Review["ci"] = { sha: head, runId: last.runId, jobId: randomUUID(), workflowSha,
        tests: last.tests, passed: last.passed, conclusion: "success", exit: 0 };
      if (review.headSha !== head || review.baseSha !== repo.sha || !await access(stop)
          || !await evidence.record({ ...ref, attempt: 1, baseSha: repo.sha, sha: head, patch: review.patch, ci })) throw Error();
      const saved = await evidence.read(ref);
      if (stop.aborted || saved?.sha !== head || saved.patch !== review.patch || saved.ci.runId !== ci.runId
          || saved.ci.jobId !== ci.jobId || saved.ci.workflowSha !== workflowSha) throw Error();
      reviews.set(run.id, { workspace, repo, ci });
      Object.assign(run, review, { state: "succeeded" });
    } catch {
      await store.cancel(ref).catch(() => false);
      run.state = stop.aborted ? "cancelled" : "failed";
      if (run.state === "failed") run.failure = denied ? "access" : run.phase === "fetch" ? "repository" : run.phase;
    } finally {
      if (!reviews.has(run.id)) {
        try { workspace?.close(); } catch { run.state = "failed"; run.failure = "repository"; }
      }
      delete run.phase;
      run.endedAt = Date.now();
    }
  }

  async function start(input: LiveStart) {
    if (lifetime.aborted || active || runs.length >= 20 || !input || typeof input !== "object"
        || Object.keys(input).some(k => !["repoId", "path", "baseSha", "harness", "instruction", "taskId"].includes(k))) return;
    const { repoId, path, baseSha, harness, instruction, taskId = randomUUID() } = input;
    const repo = repos.find(r => r.id === repoId);
    if (!repo || baseSha !== repo.sha || !config.repositories.find(r => r.id === repoId)?.files.includes(path)
        || !config.models.includes(harness) || !isHarnessRequest({ harness, instruction })) return;
    const previous = latest(taskId);
    if (input.taskId !== undefined && (!previous || previous.repository?.id !== repoId
        || previous.repository.path !== path || previous.baseSha !== baseSha)) return;
    const id = randomUUID();
    const ref = { ownerId, taskId, runId: id };
    const done = Promise.withResolvers<void>();
    const work = { ref, stop: new AbortController(), done: done.promise };
    active = work;
    const release = () => { active = undefined; done.resolve(); };
    let launched = false;
    try {
      if (!await deps.catalog.current(repo, lifetime) || lifetime.aborted) return;
      if (!previous && !await store.createTask(ownerId, taskId)) return;
      if (!await store.createRun(ref, baseSha, { harness, instruction })) return;
      if (previous) await discard(previous.id);
      if (lifetime.aborted) { await store.cancel(ref); return; }
      const run: ReviewRun = {
        id, taskId, title: previous?.title ?? Array.from(instruction.trim().replace(/\s+/gu, " ")).slice(0, 60).join(""),
        repository: { id: repoId, name: repo.name, branch: repo.branch, path }, baseSha, harness, instruction,
        sample: false, scenario: "direct", startedAt: Date.now(), state: "running", phase: "fetch", checks: [], approved: false,
      };
      runs.unshift(run);
      launched = true;
      void perform(run, work, repo, path).finally(release);
      return id;
    } catch { await store.cancel(ref).catch(() => false); return; }
    finally { if (!launched) release(); }
  }

  async function cancel(id: string) {
    const work = active;
    if (!work || work.ref.runId !== id || lifetime.aborted || !await store.cancel(work.ref)) return false;
    work.stop.abort();
    await work.done;
    return true;
  }

  async function list(s: AbortSignal) {
    const until = AbortSignal.any([lifetime, s]);
    const snapshot = structuredClone(runs);
    const used = repos.filter(repo => snapshot.some(r => r.repository?.id === repo.id));
    const ok = await Promise.all(used.map(repo => deps.catalog.current(repo, until)));
    if (!until.aborted && ok.every(Boolean)) return snapshot;
  }

  async function close() {
    shutdown.abort();
    await active?.done;
    for (const id of reviews.keys()) await discard(id);
  }
  return { config: structuredClone(config), list, start, cancel, approve, close };
}
