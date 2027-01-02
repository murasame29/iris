import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Driver } from "../../packages/harness/index.ts";
import type { Repository } from "../../packages/repositories/github.ts";
import { withTestDatabase } from "../../packages/tasks/test-database.ts";
import { liveSession } from "./live.ts";
import type { LiveStart } from "./types.ts";

const integration = { skip: !process.env.IRIS_TEST_DATABASE_URL && "set IRIS_TEST_DATABASE_URL" };
const signal = new AbortController().signal;
const repo: Repository = { id: 7, name: "lab/public", branch: "main", sha: "a".repeat(40), ownerId: "42", canPush: true };
const repos = [repo, { ...repo, id: 8, name: "lab/other" }];
const names = repos.map(r => r.name);
const files = ["docs/intro.md", "README.md"];
const input: LiveStart = { repoId: repo.id, baseSha: repo.sha, path: files[0], harness: "ollama", instruction: "見出しを変更" };
type Session = Awaited<ReturnType<typeof liveSession>>;
type Dependencies = NonNullable<Parameters<typeof liveSession>[4]>;

// Substitute every external boundary. Task transitions, evidence and approvals use real PostgreSQL.
function simulate() {
  const state = { access: true, fault: "", editors: [] as string[], checks: 0, open: 0, interrupted: false };
  const original = "# Before\n";
  let revision = 0;
  const editor = (billing: Driver["billing"]): Dependencies["kiro"] => (file, authorize) => ({
    billing,
    async run(request) {
      if (!await authorize(request.signal) || request.signal.aborted) throw Error("private diagnostic");
      assert.equal(file.path, input.path);
      assert.equal(file.source, original);
      state.editors.push(request.harness);
      if (state.fault === "model") throw Error("private diagnostic");
      return { kind: "replacement", text: "# " + request.instruction + "\n" };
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
      if (state.fault === "wait") {
        try { await delay(10_000, undefined, { signal: s }); }
        finally { state.interrupted = s.aborted; }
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
      }
      assert.equal((await pool.query("SELECT run_id FROM iris_reviews")).rowCount, 0);
    } finally { await session.close(); }
    assert.equal(state.open, 0);
  });
});

test("cancelling an active check interrupts it and leaves a cancelled DB Run without evidence", integration, async () => {
  await withTestDatabase(async pool => {
    const { state, deps } = simulate();
    state.fault = "wait";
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
      assert.equal(run.state, "cancelled");
      assert.equal(run.patch, undefined);
      assert.equal(await session.cancel(id), false);
      assert.equal((await pool.query("SELECT state FROM iris_runs WHERE id = $1", [id])).rows[0].state, "cancelled");
      assert.equal((await pool.query("SELECT run_id FROM iris_reviews")).rowCount, 0);
    } finally { await session.close(); }
    assert.equal(state.open, 0);
  });
});
