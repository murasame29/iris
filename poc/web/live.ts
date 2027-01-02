import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { Pool } from "pg";
import { execute, type Adapter } from "../../apps/controller/run.ts";
import { createHarnesses, isHarnessRequest, type Input, type Proposal } from "../../packages/harness/index.ts";
import { approvedRefs, type Submission } from "../../packages/internal-git/submission.ts";
import { publicationStore } from "../../packages/internal-git/publications.ts";
import { validId, type Draft, type Checks } from "../../packages/internal-git/draft.ts";
import { persistentApprovals } from "../../packages/internal-git/persistent.ts";
import { openRepository } from "../../packages/internal-git/repository.ts";
import { reviewStore, type Review } from "../../packages/internal-git/review.ts";
import { githubCatalog, type Repository } from "../../packages/repositories/github.ts";
import { taskStore, type RunRef } from "../../packages/tasks/store.ts";
import { checkSource, CleanupError } from "../ci/isolated.ts";
import { history } from "../flowers/history.ts";
import { functional, workflowSha as sandboxSha, type Flowers } from "../flowers/runtime.ts";
import type { Report } from "../ci/verify.ts";
import { completedGoal, kiroGoalEditor, type GoalProgress, type Observe } from "../harness/goal.ts";
import { remainingEnglish, wholeEnglish } from "../harness/english.ts";
import { containsCredential, kiroEditor } from "../harness/kiro-edit.ts";
import { ollamaEditor } from "../harness/ollama-edit.ts";
import type { LiveConfig, LiveStart, PublishRequest, ReviewRun } from "./types.ts";

type LocalWorkspace = Awaited<ReturnType<typeof openRepository>>;
type MaybeAsync<T> = T | Promise<T>;
export type Workspace = {
  files: string[];
  read(path: string): MaybeAsync<string>;
  review(sha: string): MaybeAsync<ReturnType<LocalWorkspace["review"]>>;
  commit(expectedHead: string, path: string, candidate: string): MaybeAsync<string>;
  close(): MaybeAsync<void>;
};
type Editor = (file: { path: string; source: string; workspace: Workspace },
  authorize: Parameters<typeof kiroEditor>[1], observe?: Observe) => ReturnType<typeof kiroEditor>;
export type LiveDependencies = {
  catalog: ReturnType<typeof githubCatalog>;
  open(repo: Repository, signal: AbortSignal): Promise<Workspace>;
  kiro: Editor;
  ollama: Editor;
  check: typeof checkSource;
  publish?(workspace: Workspace, draft: Draft, checks: Checks, signal: AbortSignal): Promise<Submission>;
};
type Work = { ref: RunRef; stop: AbortController; done: Promise<void> };
const localSha = createHash("sha1").update(readFileSync(new URL("../ci/isolated.ts", import.meta.url))).digest("hex");
const target = (r: Repository) => ({ repoId: r.id, repo: r.name, branch: r.branch, baseSha: r.sha });

type SandboxRecord = { inputSha: string; baselineUid: string; editorUid: string; passed: number; goal?: GoalProgress };

// A session that stops while either INSERT is blocked must not leave a review for the next session.
async function saveReview(pool: Pool, review: Review, sandbox: SandboxRecord | undefined,
  allowed: () => Promise<boolean>, signal: AbortSignal) {
  const client = await pool.connect();
  let discard = false;
  try {
    signal.throwIfAborted();
    await client.query("BEGIN");
    const rows = reviewStore(client);
    if (!await rows.record(review)) throw Error("Review was not recorded");
    const saved = await rows.read(review);
    const { sha, patch, ci } = review;
    if (saved?.sha !== sha || saved.patch !== patch || saved.ci.runId !== ci.runId
        || saved.ci.jobId !== ci.jobId || saved.ci.workflowSha !== ci.workflowSha || saved.ci.tests !== ci.tests) throw Error();
    if (sandbox) {
      signal.throwIfAborted();
      await client.query(
        `INSERT INTO iris_sandbox_runs (run_id, input_sha, sha, baseline_uid, editor_uid,
          ci_run_id, workflow_sha, tests, before_passed) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [review.runId, sandbox.inputSha, sha, sandbox.baselineUid, sandbox.editorUid,
          ci.runId, ci.workflowSha, ci.tests, sandbox.passed]);
      if (sandbox.goal) {
        const { stage, summary, criteria, turn, remaining } = sandbox.goal;
        if (stage !== "met" || (remaining !== undefined && remaining !== 0)) throw Error();
        const goal = completedGoal(summary, criteria, turn, remaining === 0);
        await client.query(
          `INSERT INTO iris_review_goals (run_id, summary, criteria, turns, checked_translation)
           VALUES ($1,$2,$3,$4,$5)`, [review.runId, goal.summary, goal.criteria, goal.turn, remaining === 0]);
      }
    }
    // Recheck after lock waits. This callback only queries the catalog, never the connection pool.
    if (!await allowed()) throw Error("Review no longer authorized");
    signal.throwIfAborted();
    await client.query("COMMIT");
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { discard = true; }
    throw error;
  } finally { client.release(discard); }
}

export async function liveSession(pool: Pool, names: string[], kiro: boolean, signal: AbortSignal,
  deps: LiveDependencies = {
    catalog: githubCatalog(names), open: openRepository, check: checkSource,
    kiro: (file, grant, progress) => kiroGoalEditor(file, grant, progress ?? (() => {})),
    ollama: (file, grant) => ollamaEditor(file, grant),
  },
  flowers?: Flowers, persistent = false) {
  if (persistent && !flowers) throw Error("Persistent mode requires flowers");
  const workflowSha = flowers ? sandboxSha : localSha;
  const runtime = flowers ? { runtime: "flowers" as const, ...(persistent && { persistent: true as const }) } : {};
  await flowers?.prepare(signal);
  const store = taskStore(pool);
  const evidence = reviewStore(pool);
  const shutdown = new AbortController();
  const lifetime = AbortSignal.any([signal, shutdown.signal]);
  // Once any live check observes a revocation, no in-flight or later operation may reuse this session.
  async function permitted(repo: Repository, parent: AbortSignal) {
    const until = AbortSignal.any([lifetime, parent]);
    if (until.aborted) return false;
    const ok = await deps.catalog.current(repo, until).catch(() => false);
    if (!ok && !until.aborted) shutdown.abort();
    return ok === true && !until.aborted;
  }

  const repos = await deps.catalog.list(lifetime);
  const ownerId = repos[0]?.ownerId;
  if (!ownerId || repos.some(r => r.ownerId !== ownerId)) throw Error("No verified public repositories");
  // Only an explicitly enabled operator can submit from the persistent, single-repository session.
  const publisher = persistent && repos.length === 1 && repos[0].canPush ? deps.publish : undefined;
  const journal = publicationStore(pool);
  const config: LiveConfig = { ...runtime, ...(publisher && { allowDraftPR: true as const }), mode: "github", repositories: [], models: kiro ? ["ollama", "kiro-cli"] : ["ollama"] };
  for (const repo of repos) {
    const { id, name, branch, sha } = repo;
    const workspace = await deps.open(repo, lifetime);
    try {
      if (!workspace.files.length || !await permitted(repo, lifetime)) throw Error("Repository changed");
      config.repositories.push({ id, name, branch, sha, files: [...workspace.files] });
    } finally { await workspace.close(); }
  }
  lifetime.throwIfAborted();
  const archived = persistent ? await history(pool, repos) : [];
  lifetime.throwIfAborted();
  const runs: ReviewRun[] = [];
  const reviews = new Map<string, { workspace: Workspace; repo: Repository; ci: Review["ci"] }>();
  let active: Work | undefined;
  const approving = new Set<string>();
  const latest = (taskId: string) => runs.find(r => r.taskId === taskId);
  const eligible = (taskId: string, id: string) => !lifetime.aborted && active?.ref.taskId !== taskId
    && latest(taskId)?.id === id && reviews.has(id);
  const checks: Checks = {
    async current(draft) {
      const review = reviews.get(draft.runId);
      if (!review || !eligible(draft.taskId, draft.runId) || !await permitted(review.repo, lifetime)) return;
      const run = await store.getRun(draft);
      const saved = await evidence.read(draft);
      if (!run || !saved || !eligible(draft.taskId, draft.runId)) return;
      const { baseSha, headSha, patch } = await review.workspace.review(draft.sha);
      if (baseSha !== review.repo.sha || saved.patch !== patch || latest(draft.taskId)?.patch !== patch) return;
      return { run, headSha, target: target(review.repo), ci: saved.ci };
    },
    async canWrite(draft) {
      const review = reviews.get(draft.runId);
      return !!review?.repo.canPush && draft.ownerId === ownerId && eligible(draft.taskId, draft.runId)
        && await permitted(review.repo, lifetime);
    },
  };
  const approvals = persistentApprovals(pool, checks);

  async function discard(id: string) {
    await approvals.cancel(id, ownerId);
    await reviews.get(id)?.workspace.close();
    reviews.delete(id);
  }

  async function approve(id: string, headSha: string, ciRunId: string) {
    if (approving.has(id) || publishing) return false;
    approving.add(id);
    try {
      const run = runs.find(r => r.id === id);
      const review = reviews.get(id);
      if (!run || !review || !eligible(run.taskId, id) || run.state !== "succeeded" || run.approved || run.publication
          || run.headSha !== headSha || ciRunId !== review.ci.runId || !review.repo.canPush) return false;
      const { ci, repo } = review;
      if (!await approvals.register(id, { ...target(repo), ownerId, taskId: run.taskId, runId: id,
        attempt: 1, sha: headSha, ciRunId, ciJobId: ci.jobId, workflowSha, tests: ci.tests })) return false;
      if (!await approvals.consume(id, ownerId, () => eligible(run.taskId, id)) || !eligible(run.taskId, id)) return false;
      // Local acknowledgment only. No push, remote branch creation or PR.
      await review.workspace.close();
      reviews.delete(id);
      run.approved = true;
      delete run.publishHead;
      return true;
    } catch { return false; }
    finally { approving.delete(id); }
  }

  // The actor and all evidence come from the authenticated session. The browser echoes
  // the exact destination and revision it displayed, but cannot choose another branch.
  let publishing: Promise<void> | undefined;
  async function publish(id: string, input: PublishRequest, request: AbortSignal) {
    const run = runs.find(r => r.id === id), review = reviews.get(id);
    if (!publisher || publishing || active || approving.size || request.aborted || !review || !run
        || !run.publishHead || run.approved || run.publication || run.readOnly || !eligible(run.taskId, id)
        || !review.repo.canPush || run.state !== "succeeded" || run.headSha !== review.ci.sha) return false;
    const { workspace, repo, ci } = review;
    const expected: Draft = { ...target(repo), ownerId, runId: id, taskId: run.taskId, attempt: 1, sha: ci.sha,
      ciRunId: ci.runId, ciJobId: ci.jobId, workflowSha: ci.workflowSha, tests: ci.tests };
    const { head } = approvedRefs(expected);
    if (head !== run.publishHead || !isDeepStrictEqual(input, {
      action: "publish-draft", repoId: repo.id, repo: repo.name, branch: repo.branch, baseSha: repo.sha,
      headSha: ci.sha, ciRunId: ci.runId, head,
    })) return false;
    const until = AbortSignal.any([lifetime, request, AbortSignal.timeout(180_000)]);
    const done = Promise.withResolvers<void>();
    publishing = done.promise;
    const approval = "publish-" + id;
    const current = () => !until.aborted && eligible(run.taskId, id) && reviews.get(id) === review;
    try {
      if (!current() || !await approvals.register(approval, expected)) return false;
      const draft = await approvals.consume(approval, ownerId, current);
      if (!draft || !isDeepStrictEqual(draft, expected) || !current()) return false;
      // A committed reservation survives transport errors, process death and lost responses.
      if (!await journal.reserve(draft)) return false;
      run.publication = { status: "pending", head };
      delete run.publishHead;
      const authorized = async (d: Draft) => current() && isDeepStrictEqual(d, draft)
        && (await journal.read(d))?.status === "pending" && current();
      const guarded: Checks = {
        current: async d => await authorized(d) ? checks.current(d) : undefined,
        canWrite: async d => await authorized(d) && await checks.canWrite(d) && current(),
      };
      const result = current() ? await publisher(workspace, draft, guarded, until) : { status: "cancelled" as const };
      if (!await journal.finish(draft, result)) return false;
      // Show only a validated durable result, never unchecked RPC fields.
      const saved = await journal.read(draft);
      if (!saved || saved.status === "pending") return false;
      run.publication = saved;
      return true;
    } catch {
      // A pending reservation is never handed to a second publisher.
      return false;
    } finally {
      try {
        if (run.publication) {
          reviews.delete(id);
          await workspace.close();
        }
      } finally { publishing = undefined; done.resolve(); }
    }
  }

  async function perform(run: ReviewRun, work: Work, repo: Repository, path: string, inherited?: Workspace) {
    const { ref } = work;
    const stop = AbortSignal.any([lifetime, work.stop.signal]);
    const deadline = Date.now() + 240_000;
    let workspace = inherited;
    const inputSha = run.continuedFrom ?? repo.sha;
    let head = repo.sha;
    let slot: string | undefined;
    let editorUid: string | undefined;
    let pending: ReturnType<Adapter["execute"]> | undefined;
    let model: Promise<Proposal> | undefined;
    let editing: Promise<string> | undefined;
    function saveCheck(result: Report, attempt: number, expected: string, uid?: string) {
      const { sha, runId, tests, passed, status, exit } = result;
      const count = flowers && functional(repo.name, path) ? 4 : 2;
      if (sha !== expected || !validId(runId) || (uid && runId !== uid) || tests !== count || exit !== 0
          || run.checks.some(c => c.runId === runId)
          || !Number.isInteger(passed) || passed < 0 || passed > tests
          || status !== (passed === tests ? "passed" : "failed")) throw Error("Invalid check");
      run.checks.push({ sha, runId, tests, passed, success: status === "passed", attempt });
      return status === "passed";
    }
    let denied = false;
    let cleanupFailed = false;
    async function access(s: AbortSignal) {
      if (s.aborted || stop.aborted || active !== work) return false;
      const ok = await permitted(repo, s);
      if (!ok && !s.aborted) denied = true;
      return ok && !s.aborted && !denied && !stop.aborted && active === work;
    }

    // Attempt 0 may take several model turns. Only the final candidate becomes a commit for independent CI.
    const step: Adapter["execute"] = async (a, uid, s) => {
      async function current(until: AbortSignal) {
        const row = await store.getRun(ref);
        return !until.aborted && !stop.aborted && !denied && active === work && slot === uid
          && row?.state === "running" && row.attempt === a.attempt && row.sha === a.sha && row.baseSha === repo.sha;
      }
      const authorized = async (until: AbortSignal) => await current(until) && await access(until) && await current(until);
      if (!await current(s) || a.sha !== head) return false;
      if (a.attempt === 0) {
        workspace ??= await deps.open(repo, s);
        s.throwIfAborted();
        const file = { path, source: await workspace.read(path), workspace };
        if (containsCredential(file.source)) { run.failure = "sensitive"; return false; }
        const request = await store.getRequest(ref);
        const bound = await pool.query(
          `SELECT 1 FROM iris_live_inputs WHERE run_id = $1 AND task_id = $2 AND base_sha = $3
           AND repo_id = $4 AND repo = $5 AND branch = $6 AND path = $7 AND COALESCE(parent_sha, base_sha) = $8`,
          [run.id, run.taskId, repo.sha, repo.id, repo.name, repo.branch, path, inputSha]);
        if (bound.rowCount !== 1 || s.aborted) return false;
        if (!request || request.harness !== run.harness || request.instruction !== run.instruction) return false;
        if (flowers) {
          run.phase = "check";
          if (!await authorized(s)) return false;
          const baseline = await flowers.create("baseline", deadline, s);
          try {
            if (baseline === uid || !await authorized(s)) return false;
            const report = await flowers.check(baseline, "baseline", inputSha, repo.name, path, file.source, s);
            if (!await current(s)) return false;
            saveCheck(report, 0, inputSha, baseline);
          } finally { await flowers.remove(baseline); }
        }
        run.phase = "model";
        const driver = request.harness === "kiro-cli" ? deps.kiro(file, authorized, goal => {
          if (active === work && !s.aborted) run.goal = goal;
        }) : deps.ollama(file, authorized);
        const harnesses = createHarnesses({ [request.harness]: {
          billing: driver.billing, run: (input: Input) => model = driver.run(input),
        } });
        const result = await harnesses.dispatch({ request, sandboxUid: uid, sha: inputSha, signal: s, deadline }, {
          current,
          grantIncluded: async id => kiro && id === "kiro-cli",
          async accept(edit, until) {
            if (edit.kind !== "replacement" || !workspace || !await authorized(until)) return false;
            if (containsCredential(edit.text)) { run.failure = "sensitive"; return false; }
            if ((run.goal && run.goal.stage !== "met") || (wholeEnglish(path, request.instruction)
                && remainingEnglish(file.source, edit.text).length)) { run.failure = "incomplete"; return false; }
            const text = flowers ? await (editing = flowers.edit(uid, path, file.source, edit.text, until)) : edit.text;
            if (text !== edit.text || until.aborted || (flowers && !await authorized(until))) return false;
            head = await workspace.commit(inputSha, path, text);
            return head !== inputSha && head !== repo.sha;
          },
        });
        if (result !== "accepted" && run.goal && run.goal.stage !== "met" && !denied && !stop.aborted) {
          run.goal = { ...run.goal, stage: "incomplete" };
          run.failure ??= "incomplete";
        }
        return result === "accepted" ? "proposed" : false;
      }
      if (!workspace || a.attempt !== 1 || head === repo.sha) return false;
      const verified = await workspace.review(head);
      if (verified.headSha !== a.sha || verified.baseSha !== repo.sha) return false;
      if (flowers && !await authorized(s)) return false;
      const source = await workspace.read(path);
      const report = flowers ? await flowers.check(uid, "check", head, repo.name, path, source, s)
        : await deps.check(head, path, source, s);
      return await current(s) && saveCheck(report, 1, a.sha, flowers ? uid : undefined);
    };
    const sandbox: Adapter = {
      async create(a, limit, s) {
        if (slot || a.sha !== head) throw Error();
        try {
          slot = flowers ? await flowers.create(a.attempt === 0 ? "edit" : "check", limit, s) : randomUUID();
          if (a.attempt === 0) editorUid = slot;
          return slot;
        } catch (error) {
          if (error instanceof CleanupError) cleanupFailed = true;
          throw error;
        }
      },
      execute(a, uid, s) { return pending = step(a, uid, s); },
      async remove(_a, uid) {
        // Both controller and dispatcher can return early on abort. Drain the underlying operations.
        try {
          try { await pending; } catch (error) { if (error instanceof CleanupError) cleanupFailed = true; }
          await model?.catch(() => {});
          await editing?.catch(() => {});
          if (uid !== slot) throw Error();
        } finally {
          try { await flowers?.remove(uid); }
          catch { cleanupFailed = true; }
          slot = undefined;
        }
        if (cleanupFailed) throw new CleanupError("Unconfirmed cleanup");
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
      if (result !== "succeeded" || last?.attempt !== 1 || !last.success || last.sha !== head || stop.aborted) throw Error();
      run.phase = "review";
      const review = await workspace.review(head);
      const ci: Review["ci"] = { sha: head, runId: last.runId, jobId: randomUUID(), workflowSha,
        tests: last.tests, passed: last.passed, conclusion: "success", exit: 0 };
      if (review.headSha !== head || review.baseSha !== repo.sha || !await access(stop)) throw Error();
      let proof: SandboxRecord | undefined;
      if (flowers) {
        const before = run.checks[0];
        if (!editorUid || run.checks.length !== 2 || before.attempt !== 0
            || before.sha !== inputSha || before.tests !== last.tests || cleanupFailed) throw Error();
        proof = { inputSha, baselineUid: before.runId, editorUid, passed: before.passed, goal: run.goal };
      }
      await saveReview(pool, { ...ref, attempt: 1, baseSha: repo.sha, sha: head, patch: review.patch, ci },
        proof, () => access(stop), stop);
      reviews.set(run.id, { workspace, repo, ci });
      Object.assign(run, review, { state: "succeeded" });
      if (publisher && repo.canPush) {
        run.publishHead = approvedRefs({ ...target(repo), ...ref, attempt: 1, sha: head,
          ciRunId: ci.runId, ciJobId: ci.jobId, workflowSha, tests: ci.tests }).head;
      }
    } catch {
      await store.cancel(ref).catch(() => false);
      run.state = stop.aborted && !cleanupFailed ? "cancelled" : "failed";
      if (run.state === "failed") run.failure ??= denied ? "access" : run.phase === "fetch" ? "repository" : run.phase;
    } finally {
      if (!reviews.has(run.id)) {
        try { await workspace?.close(); } catch { run.state = "failed"; run.failure = "repository"; }
      }
      delete run.phase;
      run.endedAt = Date.now();
    }
  }

  async function start(input: LiveStart) {
    if (lifetime.aborted || publishing || active || runs.length >= 20 || !input || typeof input !== "object"
        || Object.keys(input).some(k => !["repoId", "path", "baseSha", "harness", "instruction", "taskId", "parentSha"].includes(k))) return;
    const { repoId, path, baseSha, harness, instruction, parentSha, taskId = randomUUID() } = input;
    const repo = repos.find(r => r.id === repoId);
    if (!repo || baseSha !== repo.sha || !config.repositories.find(r => r.id === repoId)?.files.includes(path)
        || !config.models.includes(harness) || !isHarnessRequest({ harness, instruction })
        || containsCredential(instruction) || containsCredential(path)) return;
    const previous = latest(taskId);
    if (input.taskId !== undefined && (!previous || approving.has(previous.id) || previous.repository?.id !== repoId
        || previous.repository.path !== path || previous.baseSha !== baseSha)) return;
    const parent = parentSha !== undefined && previous ? reviews.get(previous.id) : undefined;
    if (parentSha !== undefined && (!parent || !previous || previous.approved || previous.state !== "succeeded"
        || previous.headSha !== parentSha || parent.ci.sha !== parentSha)) return;
    const id = randomUUID();
    const ref = { ownerId, taskId, runId: id };
    const done = Promise.withResolvers<void>();
    const work = { ref, stop: new AbortController(), done: done.promise };
    active = work;
    const release = () => { active = undefined; done.resolve(); };
    let launched = false;
    try {
      if (!await permitted(repo, lifetime) || lifetime.aborted) return;
      if (parent && previous && parentSha) {
        const saved = await evidence.read({ ownerId, taskId, runId: previous.id });
        const git = await parent.workspace.review(parentSha);
        if (git.headSha !== parentSha || git.baseSha !== baseSha || saved?.sha !== parentSha
            || saved.patch !== git.patch || saved.patch !== previous.patch || saved.ci.runId !== parent.ci.runId) return;
      }
      if (!previous && !await store.createTask(ownerId, taskId)) return;
      if (!await store.createRun(ref, baseSha, { harness, instruction })) return;
      await pool.query(
        `INSERT INTO iris_live_inputs (run_id, task_id, base_sha, repo_id, repo, branch, path, parent_run_id, parent_sha)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, taskId, baseSha, repo.id, repo.name, repo.branch, path, parent ? previous!.id : null, parentSha ?? null]);
      if (previous && !parent) await discard(previous.id);
      if (lifetime.aborted) { await store.cancel(ref); return; }
      const run: ReviewRun = {
        ...runtime, ...(parentSha && { continuedFrom: parentSha }), ...(!repo.canPush && { readOnly: true }),
        id, taskId, title: previous?.title ?? Array.from(instruction.trim().replace(/\s+/gu, " ")).slice(0, 60).join(""),
        repository: { id: repoId, name: repo.name, branch: repo.branch, path }, baseSha, harness, instruction,
        sample: false, scenario: "direct", startedAt: Date.now(), state: "running", phase: "fetch", checks: [], approved: false,
      };
      // Transfer sole ownership only after every precondition and insert has succeeded.
      if (previous) delete previous.publishHead;
      if (parent) reviews.delete(previous!.id);
      runs.unshift(run);
      launched = true;
      void perform(run, work, repo, path, parent?.workspace).finally(release);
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

  async function getConfig(s: AbortSignal) {
    const ok = await Promise.all(repos.map(repo => permitted(repo, s)));
    if (!s.aborted && !lifetime.aborted && ok.every(Boolean)) return structuredClone(config);
  }

  async function list(s: AbortSignal) {
    const until = AbortSignal.any([lifetime, s]);
    const snapshot = structuredClone([...runs, ...archived]);
    const used = repos.filter(repo => snapshot.some(r => r.repository?.id === repo.id));
    const ok = await Promise.all(used.map(repo => permitted(repo, until)));
    if (!until.aborted && ok.every(Boolean)) return snapshot;
  }

  async function close() {
    shutdown.abort();
    await active?.done;
    await publishing;
    const closed = await Promise.allSettled([...reviews.keys()].map(discard));
    if (closed.some(r => r.status === "rejected")) throw Error("Workspace cleanup failed");
  }
  return { config: structuredClone(config), getConfig, list, start, cancel, approve, ...(publisher && { publish }), close };
}
