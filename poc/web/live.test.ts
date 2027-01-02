import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Driver } from "../../packages/harness/index.ts";
import type { Repository } from "../../packages/repositories/github.ts";
import { withTestDatabase } from "../../packages/tasks/test-database.ts";
import { CleanupError } from "../ci/isolated.ts";
import { liveSession } from "./live.ts";
import { approvedRefs } from "../../packages/internal-git/submission.ts";
import type { LiveStart, PublishRequest, ReviewRun } from "./types.ts";

const integration = { skip: !process.env.IRIS_TEST_DATABASE_URL && "set IRIS_TEST_DATABASE_URL" };
const signal = new AbortController().signal;
const repo: Repository = { id: 7, name: "lab/public", branch: "main", sha: "a".repeat(40), ownerId: "42", canPush: true };
const repos = [repo, { ...repo, id: 8, name: "lab/other", canPush: false }];
const names = repos.map(r => r.name);
const files = ["docs/intro.md", "README.md"];
const original = "# Before\n";
const input: LiveStart = { repoId: repo.id, baseSha: repo.sha, path: files[0], harness: "ollama", instruction: "見出しを変更" };
type Session = Awaited<ReturnType<typeof liveSession>>;
type Dependencies = NonNullable<Parameters<typeof liveSession>[4]>;

// Substitute every external boundary. Task transitions, evidence and approvals use real PostgreSQL.
function simulate() {
  const state = { access: true, fault: "", editors: [] as string[], sources: [] as string[], checks: 0,
    parents: [] as string[], open: 0, interrupted: false, resume: Promise.withResolvers<void>() };
  let revision = 0;
  const editor = (billing: Driver["billing"]): Dependencies["kiro"] => (file, authorize) => ({
    billing,
    async run(request) {
      if (!await authorize(request.signal) || request.signal.aborted) throw Error("private diagnostic");
      assert.equal(file.path, input.path);
      state.sources.push(file.source);
      state.editors.push(request.harness);
      if (state.fault === "model") throw Error("private diagnostic");
      if (state.fault === "pause-model") await state.resume.promise;
      const prefix = file.source === original ? "# " : file.source.trimEnd() + " / ";
      return { kind: "replacement", text: prefix + request.instruction + "\n" };
    },
  });
  const deps: Dependencies = {
    catalog: {
      async list() { return repos.map(r => ({ ...r })); },
      async current(r, s) {
        return !s.aborted && state.access && repos.some(p => p.id === r.id && p.name === r.name
          && p.sha === r.sha && p.ownerId === r.ownerId && p.branch === r.branch && p.canPush === r.canPush);
      },
    },
    async open(r, s) {
      if (s.aborted) throw Error("private diagnostic");
      state.open++;
      let head = r.sha, path = "", text = original, closed = false;
      return {
        files: [...files],
        read(name) {
          assert.ok(!closed && files.includes(name));
          return path === name ? text : original;
        },
        commit(parent, name, candidate) {
          assert.ok(!closed && parent === head && files.includes(name) && candidate !== text);
          state.parents.push(parent);
          path = name;
          text = candidate;
          head = (++revision).toString(16).padStart(40, "0");
          return head;
        },
        review(sha) {
          assert.ok(!closed && head === sha && path);
          return { baseSha: r.sha, headSha: head, patch: "diff --git a/" + path + " b/" + path + "\n"
            + "--- a/" + path + "\n+++ b/" + path + "\n@@ -1 +1 @@\n-" + original + "+" + text };
        },
        close() { if (!closed) state.open--; closed = true; },
      };
    },
    async check(sha, path, source, s) {
      assert.equal(path, input.path);
      assert.notEqual(source, original);
      state.checks++;
      if (state.fault === "pause-check") await state.resume.promise;
      if (state.fault === "wait" || state.fault === "cleanup") {
        try { await delay(10_000, undefined, { signal: s }); }
        catch {
          if (state.fault === "cleanup") throw new CleanupError("private diagnostic");
        } finally { state.interrupted = s.aborted; }
        throw Error("private diagnostic");
      }
      const ok = state.fault !== "check";
      return { sha: state.fault === "stale" ? repo.sha : sha, runId: randomUUID(), tests: 2,
        passed: ok ? 2 : 1, exit: 0, status: ok ? "passed" : "failed", log: ["private diagnostic"] };
    },
    kiro: editor("included"), ollama: editor("offline"),
  };
  return { state, deps };
}

async function finished(session: Session, id: string) {
  for (let i = 0; i < 500; i++) {
    const run = (await session.list(signal))?.find(item => item.id === id);
    if (run?.endedAt !== undefined) return run;
    await delay(10);
  }
  throw Error("Live Run did not finish");
}

test("live starts serialize, pin the target across retries and approve only the latest passing revision once", integration, async () => {
  await withTestDatabase(async pool => {
    const { state, deps } = simulate();
    const session = await liveSession(pool, names, true, signal, deps);
    try {
      assert.equal(session.config.mode, "github");
      assert.ok(session.config.models.includes("kiro-cli"));
      assert.deepEqual(await session.list(signal), []);
      const [id, duplicate] = await Promise.all([session.start(input), session.start(input)]);
      assert.ok(id);
      assert.equal(duplicate, undefined);
      const first = await finished(session, id);
      assert.equal(first.state, "succeeded");
      assert.equal(first.readOnly, undefined);
      assert.equal(first.continuedFrom, undefined);
      assert.deepEqual(first.repository, { id: repo.id, name: repo.name, branch: repo.branch, path: input.path });
      assert.match(first.patch!, /\+# 見出しを変更\n/);
      assert.equal(await session.cancel(id), false);
      assert.equal(first.checks.at(-1)?.sha, first.headSha);
      const again = { ...input, taskId: first.taskId, harness: "kiro-cli", instruction: "もう一度変更" } as const;
      for (const change of [{ path: files[1] }, { repoId: repos[1].id }, { baseSha: "b".repeat(40) }]) {
        assert.equal(await session.start({ ...again, ...change }), undefined);
      }
      const next = await session.start(again);
      assert.ok(next);
      const latest = await finished(session, next);
      assert.equal(latest.taskId, first.taskId);
      assert.equal(latest.state, "succeeded");
      assert.equal(latest.baseSha, input.baseSha);
      assert.equal(latest.instruction, again.instruction);
      assert.equal(latest.continuedFrom, undefined);
      assert.deepEqual(state.sources, [original, original]);
      assert.deepEqual(state.parents, [repo.sha, repo.sha]);
      const standalone = await pool.query("SELECT parent_run_id, parent_sha FROM iris_live_inputs WHERE run_id = $1", [next]);
      assert.deepEqual(standalone.rows, [{ parent_run_id: null, parent_sha: null }]);
      assert.ok(latest.headSha && latest.headSha !== first.headSha);
      const head = latest.headSha, ci = latest.checks.at(-1)!.runId, oldCi = first.checks.at(-1)!.runId;
      assert.equal(await session.approve(id, first.headSha!, oldCi), false);
      assert.equal(await session.approve(next, first.headSha!, ci), false);
      assert.equal(await session.approve(next, head, oldCi), false);
      const approvals = await Promise.all([session.approve(next, head, ci), session.approve(next, head, ci)]);
      assert.equal(approvals.filter(Boolean).length, 1);
      assert.equal(await session.approve(next, head, ci), false);
      const history = await session.list(signal);
      assert.equal(history?.find(run => run.id === next)?.approved, true);
      assert.doesNotMatch(JSON.stringify(history), /private diagnostic/);
      assert.deepEqual(state.editors, ["ollama", "kiro-cli"]);
      const evidence = await pool.query(
        `SELECT v.sha, v.ci_run_id, v.patch, a.repo, a.state FROM iris_reviews v
         JOIN iris_draft_approvals a USING (run_id, task_id, owner_id, sha, ci_run_id)
         WHERE v.run_id = $1 AND a.state = 'consumed'`, [next]);
      assert.deepEqual(evidence.rows, [{ sha: head, ci_run_id: ci, patch: latest.patch, repo: repo.name, state: "consumed" }]);
      const attempts = await pool.query("SELECT outcome FROM iris_attempts WHERE run_id = $1 ORDER BY attempt", [next]);
      assert.deepEqual(attempts.rows.map(r => r.outcome), ["proposed", "succeeded"]);
    } finally { await session.close(); }
    assert.equal(state.open, 0);
  });
});

test("unregistered targets and disabled editors cannot run, and revocation hides past reviews and blocks approval", integration, async () => {
  await withTestDatabase(async pool => {
    const { state, deps } = simulate();
    const session = await liveSession(pool, names, false, signal, deps);
    try {
      assert.deepEqual(session.config.models, ["ollama"]);
      for (const invalid of [{ repoId: 99 }, { baseSha: "b".repeat(40) }, { path: "../other.md" },
        { path: "not-listed.txt" }, { instruction: " " }, { taskId: "unknown" }, { harness: "kiro-cli" }, { harness: "codex-acp" }]) {
        assert.equal(await session.start({ ...input, ...invalid } as LiveStart), undefined);
      }
      assert.deepEqual(state.editors, []);
      assert.equal((await pool.query("SELECT id FROM iris_runs")).rowCount, 0);
      const id = await session.start(input);
      assert.ok(id);
      const run = await finished(session, id);
      assert.ok(run.patch && run.headSha);
      state.access = false;
      assert.equal(await session.approve(id, run.headSha, run.checks.at(-1)!.runId), false);
      assert.equal(await session.list(signal), undefined);
      assert.equal(await session.start(input), undefined);
      assert.deepEqual(state.editors, ["ollama"]);
      assert.equal((await pool.query("SELECT id FROM iris_draft_approvals WHERE state = 'consumed'")).rowCount, 0);
    } finally { await session.close(); }
    assert.equal(state.open, 0);
  });
});

test("failed editor, failed check and wrong CI revision never publish a review or diagnostic", integration, async () => {
  await withTestDatabase(async pool => {
    const { state, deps } = simulate();
    const session = await liveSession(pool, names, false, signal, deps);
    try {
      for (state.fault of ["model", "check", "stale"]) {
        const id = await session.start(input);
        assert.ok(id);
        const run = await finished(session, id);
        assert.equal(run.state, "failed");
        assert.equal(run.patch, undefined);
        assert.equal(run.approved, false);
        assert.doesNotMatch(JSON.stringify(run), /private diagnostic/);
        assert.equal(await session.approve(id, run.headSha ?? repo.sha, run.checks.at(-1)?.runId ?? "unknown"), false);
        assert.equal(await session.start({ ...input, taskId: run.taskId, parentSha: run.checks.at(-1)?.sha ?? repo.sha }), undefined);
      }
      assert.equal((await pool.query("SELECT run_id FROM iris_reviews")).rowCount, 0);
    } finally { await session.close(); }
    assert.equal(state.open, 0);
  });
});

for (const fault of ["wait", "cleanup"]) {
  const expected = fault === "cleanup" ? "failed" : "cancelled";
  test("cancellation during a check with " + fault + " reports " + expected + " and no evidence", integration, async () => {
    await withTestDatabase(async pool => {
      const { state, deps } = simulate();
      state.fault = fault;
      const session = await liveSession(pool, names, false, signal, deps);
      try {
        const id = await session.start(input);
        assert.ok(id);
        for (let i = 0; !state.checks && i < 500; i++) await delay(10);
        assert.equal(state.checks, 1);
        assert.equal(await session.start(input), undefined);
        assert.equal(await session.cancel(id), true);
        const run = await finished(session, id);
        assert.equal(state.interrupted, true);
        assert.equal(run.state, expected);
        assert.equal(run.patch, undefined);
        assert.doesNotMatch(JSON.stringify(run), /private diagnostic/);
        assert.equal(await session.cancel(id), false);
        const db = (await pool.query("SELECT state FROM iris_runs WHERE id = $1", [id])).rows[0].state;
        if (fault === "wait") assert.equal(db, "cancelled");
        else assert.ok(db === "cancelled" || db === "failed");
        assert.equal((await pool.query("SELECT run_id FROM iris_reviews")).rowCount, 0);
      } finally { await session.close(); }
      assert.equal(state.open, 0);
    });
  });
}

test("explicit continuation uses only the latest unapproved text and compares the full edit to the original base", integration, async () => {
  await withTestDatabase(async pool => {
    const { state, deps } = simulate();
    const session = await liveSession(pool, names, false, signal, deps);
    try {
      const id = await session.start(input);
      assert.ok(id);
      const first = await finished(session, id);
      assert.ok(first.headSha);
      const follow = { ...input, instruction: "追記", taskId: first.taskId, parentSha: first.headSha };
      for (const change of [{ taskId: undefined }, { taskId: "unknown" }, { path: files[1] },
        { repoId: repos[1].id }, { parentSha: repo.sha }, { parentSha: first.headSha.slice(0, 7) }]) {
        assert.equal(await session.start({ ...follow, ...change }), undefined);
      }
      const next = await session.start(follow);
      assert.ok(next);
      const run = await finished(session, next);
      assert.equal(run.state, "succeeded");
      assert.equal(run.taskId, first.taskId);
      assert.equal(run.continuedFrom, first.headSha);
      assert.equal(run.baseSha, repo.sha);
      assert.ok(run.headSha && run.headSha !== first.headSha);
      assert.deepEqual(state.sources, [original, "# 見出しを変更\n"]);
      assert.deepEqual(state.parents, [repo.sha, first.headSha]);
      const target = await pool.query(
        `SELECT task_id, base_sha, repo_id::float8 AS repo_id, repo, branch, path, parent_run_id, parent_sha
         FROM iris_live_inputs WHERE run_id = $1`, [next]);
      assert.deepEqual(target.rows, [{ task_id: first.taskId, base_sha: repo.sha, repo_id: repo.id,
        repo: repo.name, branch: repo.branch, path: input.path, parent_run_id: id, parent_sha: first.headSha }]);
      assert.match(run.patch!, /-# Before\n\+# 見出しを変更 \/ 追記\n/);
      const saved = await pool.query("SELECT base_sha, sha, patch FROM iris_reviews WHERE run_id = $1", [next]);
      assert.deepEqual(saved.rows, [{ base_sha: repo.sha, sha: run.headSha, patch: run.patch }]);
      assert.equal(await session.start(follow), undefined);
      assert.equal(await session.approve(id, first.headSha, first.checks.at(-1)!.runId), false);
      assert.equal(await session.approve(next, run.headSha, run.checks.at(-1)!.runId), true);
      assert.equal(await session.start({ ...follow, parentSha: run.headSha }), undefined);
      assert.equal(state.editors.length, 2);
    } finally { await session.close(); }
    assert.equal(state.open, 0);
  });
});

test("a read-only repository permits local review but cannot create or consume an approval", integration, async () => {
  await withTestDatabase(async pool => {
    const { state, deps } = simulate();
    const session = await liveSession(pool, names, false, signal, deps);
    try {
      const id = await session.start({ ...input, repoId: repos[1].id });
      assert.ok(id);
      const run = await finished(session, id);
      assert.equal(run.readOnly, true);
      assert.equal(run.state, "succeeded");
      assert.ok(run.patch && run.headSha);
      assert.equal(await session.approve(id, run.headSha, run.checks.at(-1)!.runId), false);
      assert.equal((await session.list(signal))?.[0].approved, false);
      assert.equal((await pool.query("SELECT id FROM iris_draft_approvals")).rowCount, 0);
    } finally { await session.close(); }
    assert.equal(state.open, 0);
  });
});

for (const phase of ["model", "check"]) {
  test("revocation during " + phase + " suppresses a late valid result and discards the workspace", integration, async () => {
    await withTestDatabase(async pool => {
      const { state, deps } = simulate();
      state.fault = "pause-" + phase;
      const session = await liveSession(pool, names, false, signal, deps);
      try {
        const id = await session.start(input);
        assert.ok(id);
        const entered = () => phase === "model" ? state.editors.length === 1 : state.checks === 1;
        for (let i = 0; !entered() && i < 500; i++) await delay(10);
        assert.ok(entered());
        state.access = false;
        assert.equal(await session.list(signal), undefined);
        state.resume.resolve();
        for (let i = 0; state.open > 0 && i < 500; i++) await delay(10);
        assert.equal(state.open, 0);
        assert.equal(state.checks, phase === "model" ? 0 : 1);
        assert.equal(await session.list(signal), undefined);
        assert.equal(await session.start(input), undefined);
        const db = (await pool.query("SELECT state FROM iris_runs WHERE id = $1", [id])).rows[0].state;
        assert.ok(db === "cancelled" || db === "failed");
        assert.equal((await pool.query("SELECT run_id FROM iris_reviews")).rowCount, 0);
        assert.equal((await pool.query("SELECT id FROM iris_draft_approvals")).rowCount, 0);
      } finally {
        state.resume.resolve();
        await session.close();
      }
    });
  });
}

test("a cancelled viewer does not revoke other requests but a lost permission permanently closes the catalog", integration, async () => {
  await withTestDatabase(async pool => {
    const { state, deps } = simulate();
    const session = await liveSession(pool, names, false, signal, deps);
    try {
      assert.equal(await session.getConfig(AbortSignal.abort()), undefined);
      const config = await session.getConfig(signal);
      assert.ok(config);
      config.repositories[0].files.push("fake.md");
      assert.deepEqual((await session.getConfig(signal))?.repositories[0].files, files);
      state.access = false;
      assert.equal(await session.getConfig(signal), undefined);
      state.access = true;
      assert.equal(await session.getConfig(signal), undefined);
      assert.equal(await session.list(signal), undefined);
      assert.equal(await session.start(input), undefined);
      assert.equal(state.editors.length, 0);
    } finally { await session.close(); }
  });
});

test("reject credential-shaped instructions, source and model output before persistence or disclosure", integration, async () => {
  await withTestDatabase(async pool => {
    const { state, deps } = simulate();
    const dummy = "Bearer " + "z".repeat(30);
    const open = deps.open;
    deps.open = async (r, s) => {
      const workspace = await open(r, s);
      return { ...workspace, read: path => state.fault === "source" ? dummy : workspace.read(path) };
    };
    deps.kiro = () => ({
      billing: "included",
      async run() {
        state.editors.push("kiro-cli");
        return { kind: "replacement", text: dummy };
      },
    });
    const session = await liveSession(pool, names, true, signal, deps);
    try {
      assert.equal(await session.start({ ...input, instruction: dummy }), undefined);
      assert.equal((await pool.query("SELECT id FROM iris_tasks")).rowCount, 0);
      for (state.fault of ["source", "output"]) {
        const id = await session.start({ ...input, harness: "kiro-cli" });
        assert.ok(id);
        const run = await finished(session, id);
        assert.equal(run.state, "failed");
        assert.equal(run.failure, "sensitive");
        assert.ok(!JSON.stringify(run).includes(dummy));
      }
      assert.deepEqual(state.editors, ["kiro-cli"]);
      assert.deepEqual(state.parents, []);
      assert.equal(state.checks, 0);
    } finally { await session.close(); }
  });
});

function simulatedFlowers() {
  type Flowers = NonNullable<Parameters<typeof liveSession>[5]>;
  type Stage = Parameters<Flowers["create"]>[0];
  const simulation = simulate();
  const { state } = simulation;
  const active = new Map<string, Stage>();
  const issued: Record<Stage, string[]> = { baseline: [], edit: [], check: [] };
  const flowers: Flowers = {
    async prepare(s) { s.throwIfAborted(); },
    async create(stage, deadline, s) {
      s.throwIfAborted();
      assert.ok(deadline > Date.now());
      const uid = randomUUID();
      issued[stage].push(uid);
      active.set(uid, stage);
      return uid;
    },
    async edit(uid, path, source, candidate, s) {
      s.throwIfAborted();
      assert.equal(active.get(uid), "edit");
      assert.equal(path, input.path);
      assert.equal(source, state.sources.at(-1));
      return state.fault === "tampered" ? candidate + "!" : candidate;
    },
    async check(uid, stage, sha, name, path, source, s) {
      s.throwIfAborted();
      assert.equal(active.get(uid), stage);
      assert.equal(name, repo.name);
      assert.equal(path, input.path);
      if (stage === "check" && state.fault === "revoke") state.access = false;
      const passed = source === original ? 1 : 2;
      const runId = state.fault === stage + "-uid" ? randomUUID() : uid;
      return { sha, runId, tests: 2, passed, exit: 0, status: passed === 2 ? "passed" : "failed",
        log: ["private sandbox diagnostic"] };
    },
    async remove(uid) {
      const stage = active.get(uid);
      assert.ok(active.delete(uid));
      if (state.fault === stage + "-cleanup") throw new CleanupError("private sandbox diagnostic");
    },
  };
  return { ...simulation, flowers, active, issued };
}

test("persistent flowers restores verified history on restart without prior workspaces or action rights", integration, async () => {
  await withTestDatabase(async (pool, connect) => {
    const a = simulatedFlowers();
    const session = await liveSession(pool, names, false, signal, a.deps, a.flowers, true);
    let approved: Awaited<ReturnType<typeof finished>>, pending: Awaited<ReturnType<typeof finished>>;
    try {
      const id = await session.start(input);
      assert.ok(id);
      const first = await finished(session, id);
      assert.equal(first.runtime, "flowers");
      assert.ok(first.headSha && first.patch);
      assert.deepEqual(first.checks, [
        { sha: repo.sha, runId: a.issued.baseline[0], tests: 2, passed: 1, attempt: 0, success: false },
        { sha: first.headSha, runId: a.issued.check[0], tests: 2, passed: 2, attempt: 1, success: true },
      ]);
      const next = await session.start({ ...input, taskId: first.taskId, parentSha: first.headSha, instruction: "追記" });
      assert.ok(next);
      approved = await finished(session, next);
      assert.ok(approved.headSha && approved.patch);
      assert.equal(await session.approve(next, approved.headSha, a.issued.check[1]), true);
      const saved = await pool.query(
        `SELECT input_sha, sha, baseline_uid, editor_uid, ci_run_id, before_passed
         FROM iris_sandbox_runs WHERE run_id = $1`, [next]);
      assert.deepEqual(saved.rows, [{ input_sha: first.headSha, sha: approved.headSha, baseline_uid: a.issued.baseline[1],
        editor_uid: a.issued.edit[1], ci_run_id: a.issued.check[1], before_passed: 2 }]);
      const unapproved = await session.start({ ...input, instruction: "承認を保留" });
      assert.ok(unapproved);
      pending = await finished(session, unapproved);
      assert.ok(pending.headSha && pending.patch);
      assert.equal(a.state.checks, 0);
      assert.equal(a.active.size, 0);
    } finally { await session.close(); }
    assert.equal(a.state.open, 0);

    const transient = simulatedFlowers();
    await assert.rejects(liveSession(pool, names, false, signal, transient.deps, undefined, true));
    const temporary = await liveSession(pool, names, false, signal, transient.deps, transient.flowers);
    try { assert.deepEqual(await temporary.list(signal), []); }
    finally { await temporary.close(); }

    const b = simulatedFlowers(), fresh = connect();
    try {
      const restarted = await liveSession(fresh, names, false, signal, b.deps, b.flowers, true);
      try {
        const runs = await restarted.list(signal);
        assert.ok(runs);
        assert.equal(runs.length, 3);
        assert.ok(runs.every(run => run.archived && run.readOnly && run.runtime === "flowers" && run.state === "succeeded"));
        const [latest, restored] = runs;
        assert.equal(latest.id, pending.id);
        assert.equal(latest.approved, false);
        assert.equal(restored.id, approved.id);
        assert.equal(restored.approved, true);
        assert.equal(restored.continuedFrom, approved.continuedFrom);
        assert.equal(restored.patch, approved.patch);
        assert.deepEqual(restored.checks, approved.checks);
        assert.doesNotMatch(JSON.stringify(runs), /private sandbox diagnostic/);
        for (const run of [latest, restored]) {
          assert.equal(await restarted.approve(run.id, run.headSha!, run.checks[1].runId), false);
          assert.equal(await restarted.start({ ...input, taskId: run.taskId, parentSha: run.headSha }), undefined);
          assert.equal(await restarted.cancel(run.id), false);
        }
        assert.deepEqual(b.state.editors, []);
        assert.deepEqual(b.issued, { baseline: [], edit: [], check: [] });
        assert.equal((await fresh.query("SELECT id FROM iris_draft_approvals WHERE state = 'consumed'")).rowCount, 1);
        b.state.access = false;
        assert.equal(await restarted.list(signal), undefined);
        b.state.access = true;
        assert.equal(await restarted.list(signal), undefined);
        assert.equal(await restarted.start(input), undefined);
      } finally { await restarted.close(); }
    } finally { await fresh.end(); }
    assert.equal(b.state.open, 0);
  });
});

test("mismatched Sandbox UIDs, changed edits, unconfirmed cleanup and access loss cannot publish flowers evidence", integration, async () => {
  await withTestDatabase(async pool => {
    for (const fault of ["baseline-uid", "check-uid", "tampered", "baseline-cleanup", "edit-cleanup", "check-cleanup", "revoke"]) {
      const { state, deps, flowers, active, issued } = simulatedFlowers();
      state.fault = fault;
      const session = await liveSession(pool, names, false, signal, deps, flowers, true);
      try {
        assert.deepEqual(await session.list(signal), []);
        const id = await session.start(input);
        assert.ok(id);
        if (fault === "revoke") {
          for (let i = 0; state.access && i < 500; i++) await delay(10);
          assert.equal(state.access, false);
          assert.equal(await session.list(signal), undefined);
        } else {
          const run = await finished(session, id);
          assert.equal(run.state, "failed", fault);
          assert.equal(run.patch, undefined);
          assert.doesNotMatch(JSON.stringify(run), /private sandbox diagnostic/);
        }
      } finally { await session.close(); }
      assert.equal(state.open, 0);
      assert.equal(active.size, 0);
      assert.equal(state.checks, 0);
      assert.equal(issued.baseline.length, 1);
      if (fault.startsWith("baseline-")) assert.deepEqual(state.editors, []);
      if (fault.startsWith("check-") || fault === "revoke") assert.equal(issued.check.length, 1);
      assert.equal((await pool.query("SELECT run_id FROM iris_sandbox_runs")).rowCount, 0, fault);
      assert.equal((await pool.query("SELECT run_id FROM iris_reviews")).rowCount, 0, fault);
    }
  });
});

test("shutdown while the Sandbox evidence INSERT waits rolls back both records and leaves no archived Run", integration, async () => {
  await withTestDatabase(async (pool, connect) => {
    const a = simulatedFlowers();
    const stop = new AbortController();
    const session = await liveSession(pool, names, false, stop.signal, a.deps, a.flowers, true);
    try {
      const blocker = await pool.connect();
      try {
        await blocker.query("BEGIN");
        // Permit reads, but hold the RowExclusiveLock requested by the pending INSERT.
        await blocker.query("LOCK TABLE iris_sandbox_runs IN SHARE MODE");
        assert.ok(await session.start(input));
        let waiting = false;
        for (let i = 0; !waiting && i < 500; i++) {
          const locks = await blocker.query(
            `SELECT 1 FROM pg_catalog.pg_locks
             WHERE relation = 'iris_sandbox_runs'::regclass AND mode = 'RowExclusiveLock'
               AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
          waiting = locks.rowCount === 1;
          if (!waiting) await delay(10);
        }
        assert.ok(waiting, "Sandbox evidence INSERT did not reach the lock");
        stop.abort();
      } finally {
        try { await blocker.query("ROLLBACK"); }
        finally { blocker.release(); }
      }
    } finally { await session.close(); }
    assert.equal(a.state.open, 0);
    assert.equal(a.active.size, 0);

    const fresh = connect();
    try {
      assert.equal((await fresh.query("SELECT run_id FROM iris_reviews")).rowCount, 0);
      assert.equal((await fresh.query("SELECT run_id FROM iris_sandbox_runs")).rowCount, 0);
      const b = simulatedFlowers();
      const resumed = await liveSession(fresh, names, false, signal, b.deps, b.flowers, true);
      try { assert.deepEqual(await resumed.list(signal), []); }
      finally { await resumed.close(); }
    } finally { await fresh.end(); }
  });
});

function publicationRequest(run: ReviewRun): PublishRequest {
  const { id: repoId, branch, name } = run.repository!;
  assert.ok(run.headSha && run.publishHead);
  return { action: "publish-draft", repoId, repo: name, branch, baseSha: run.baseSha,
    headSha: run.headSha, ciRunId: run.checks.at(-1)!.runId, head: run.publishHead };
}

function publishingFlowers(publish: NonNullable<Dependencies["publish"]>) {
  const a = simulatedFlowers();
  a.deps.catalog.list = async () => [{ ...repo }];
  a.deps.publish = publish;
  return a;
}

test("publication is opt-in, dedicated, single-use and survives an independent session", integration, async () => {
  await withTestDatabase(async (pool, connect) => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let writes = 0;
    const a = publishingFlowers(async (workspace, draft, checks, until) => {
      writes++;
      const { rows } = await pool.query("SELECT status FROM iris_publications WHERE run_id = $1", [draft.runId]);
      assert.deepEqual(rows, [{ status: "pending" }]);
      assert.ok(await checks.canWrite(draft));
      assert.equal((await checks.current(draft))?.ci.runId, draft.ciRunId);
      assert.equal(await checks.canWrite({ ...draft, ownerId: "99" }), false);
      assert.equal(await checks.current({ ...draft, ciJobId: "other" }), undefined);
      assert.equal((await workspace.review(draft.sha)).headSha, draft.sha);
      entered.resolve();
      await resume.promise;
      until.throwIfAborted();
      return { status: "created", number: 17, head: approvedRefs(draft).head };
    });
    const session = await liveSession(pool, [repo.name], false, signal, a.deps, a.flowers, true);
    let id = "";
    try {
      assert.equal(session.config.allowDraftPR, true);
      const publish = session.publish!;
      const local = await finished(session, (await session.start(input))!);
      const localRequest = publicationRequest(local);
      assert.ok(await session.approve(local.id, local.headSha!, localRequest.ciRunId));
      assert.equal(await publish(local.id, localRequest, signal), false);
      const first = await finished(session, (await session.start(input))!);
      const task = { ...input, taskId: first.taskId, parentSha: first.headSha, instruction: "follow up" };
      const latest = await finished(session, (await session.start(task))!);
      assert.equal(await publish(first.id, publicationRequest(first), signal), false);
      id = latest.id;
      const request = publicationRequest(latest);
      for (const change of [{ action: "approve" }, { repo: "other/project" }, { branch: "dev" }, { repoId: 77 },
        { baseSha: "c".repeat(40) }, { ciRunId: "fake" }, { headSha: first.headSha }, { head: first.publishHead },
        { actorId: repo.ownerId }]) {
        assert.equal(await publish(id, { ...request, ...change } as PublishRequest, signal), false);
      }
      assert.equal(writes, 0);
      const issued = publish(id, request, signal);
      await Promise.race([entered.promise, issued.then(() => { throw Error("publication not started"); })]);
      try {
        assert.equal(await publish(id, request, signal), false);
        assert.equal(await session.approve(id, request.headSha, request.ciRunId), false);
        assert.equal(await session.start({ ...input, taskId: latest.taskId }), undefined);
        assert.deepEqual((await session.list(signal))![0].publication, { status: "pending", head: request.head });
      } finally { resume.resolve(); }
      assert.ok(await issued);
      const [done] = (await session.list(signal))!;
      assert.deepEqual(done.publication, { status: "created", head: request.head, number: 17 });
      assert.equal(done.publishHead, undefined);
      assert.equal(done.approved, false);
      assert.equal(await publish(id, request, signal), false);
      assert.equal(await session.start({ ...task, parentSha: request.headSha }), undefined);
      assert.equal(writes, 1);
    } finally { resume.resolve(); await session.close(); }
    assert.equal(a.state.open, 0);
    const fresh = connect();
    try {
      const b = simulatedFlowers();
      const restarted = await liveSession(fresh, names, false, signal, b.deps, b.flowers, true);
      try {
        assert.equal(restarted.publish, undefined);
        assert.equal(restarted.config.allowDraftPR, undefined);
        const archive = (await restarted.list(signal))!.find(r => r.id === id)!;
        assert.ok(archive.archived && archive.readOnly && !archive.approved && !archive.publishHead);
        assert.equal(archive.publication?.status, "created");
        if (archive.publication?.status === "created") assert.equal(archive.publication.number, 17);
      } finally { await restarted.close(); }
    } finally { await fresh.end(); }
  });
});

test("missing operator replies, invalid outcomes and interruptions cannot be retried as publication", integration, async () => {
  await withTestDatabase(async pool => {
    for (const fault of ["lost", "foreign", "disconnect", "permission"]) {
      let calls = 0;
      const stop = new AbortController();
      const a = publishingFlowers(async (_workspace, _draft, _checks, s) => {
        calls++;
        if (fault === "foreign") return { status: "created", head: "iris/" + "7".repeat(64), number: 17 };
        if (fault === "disconnect") {
          stop.abort();
          s.throwIfAborted();
        }
        throw Error("private diagnostic");
      });
      const session = await liveSession(pool, [repo.name], false, stop.signal, a.deps, a.flowers, true);
      try {
        const run = await finished(session, (await session.start(input))!);
        const request = publicationRequest(run);
        if (fault === "permission") a.state.access = false;
        assert.equal(await session.publish!(run.id, request, signal), false);
        assert.equal(await session.publish!(run.id, request, signal), false);
        const { rows } = await pool.query("SELECT status FROM iris_publications WHERE run_id=$1", [run.id]);
        assert.deepEqual(rows, fault === "permission" ? [] : [{ status: "pending" }]);
        assert.equal(calls, fault === "permission" ? 0 : 1);
        assert.doesNotMatch(JSON.stringify(await session.list(signal)) ?? "", /private diagnostic/);
      } finally { await session.close(); }
      assert.equal(a.state.open, 0);
    }
  });
});
