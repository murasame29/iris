import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { submitGitHub } from "../../packages/internal-git/publish.ts";
import { openRepository } from "../../packages/internal-git/repository.ts";
import { fixture, git, mockGitHub, original, token } from "../../packages/internal-git/test-origin.ts";
import { withTestDatabase } from "../../packages/tasks/test-database.ts";
import { history } from "../../poc/flowers/history.ts";
import { kiroGoalEditor } from "../../poc/harness/goal.ts";
import { host } from "../../poc/web/http.ts";
import type { ReviewRun } from "../../poc/web/types.ts";
import { localFlowers } from "./adapter.ts";
import { control } from "./control.ts";
import { peer } from "./peer.ts";
import { residentApp } from "./server.ts";
import { localTools } from "./workspace.ts";

const integration = { skip: !process.env.IRIS_TEST_DATABASE_URL && "set IRIS_TEST_DATABASE_URL", timeout: 30_000 };

// No listening socket or external remote. Use the resident's real HTTP routing, duplex transport,
// controller, PostgreSQL, temporary Git checkout, approval gate and Git client.
for (const mode of ["single", "goal", "stalled"] as const) test("resident edit through publication / " + mode, integration, async t => {
  const guided = mode !== "single";
  const first = { edits: [{ from: 1, to: 3, lines: ["# First", "Usage", "Example"] }] };
  const replies = [
    { summary: "Translate all lines", criteria: ["No untranslated text"] }, first,
    mode === "stalled" ? first : { edits: [{ from: 4, to: 4, lines: ["Last line"] }] },
    { checks: [{ met: true, evidence: "All four lines translated" }] },
  ];
  const turns: number[] = [];
  const { input, pushes, source } = fixture(t, { "README.md": "# 最初\n使い方\n例\n最後の行\n" });
  const repo = { ...input, ownerId: "17", canPush: true };
  const names = [repo.name];
  const revision = "a".repeat(40), origin = "http://" + host;
  const appHeaders = { host, origin, "content-type": "application/json" };
  let credentials = 0;
  const removed = new Set<string>();
  await withTestDatabase(async (pool, connect) => {
    const bridge = control(pool, revision, "index");
    const app = residentApp(bridge.active, async () => true, "index");
    const [client, server] = duplexPair();
    const sandbox = localFlowers({
      async prepare() {},
      async create() { return randomUUID(); },
      async remove(id) { assert.ok(!removed.has(id)); removed.add(id); },
      async edit(_id, _path, _source, candidate) { return candidate; },
      async check(id, stage, sha) {
        const ok = stage === "check";
        return { sha, runId: id, tests: 2, passed: ok ? 2 : 1, exit: 0, status: ok ? "passed" : "failed", log: [] };
      },
    }, names);
    const channel = peer(client, client, async (method, body, signal) => {
      if (method.startsWith("sandbox.")) return sandbox.handle(method, body, signal);
      return tools.handle(method, body, signal);
    }, t.signal);
    const tools = localTools(names, guided, channel.call, {
      catalog: { async list() { return [repo]; }, async current(r) { assert.deepEqual(r, repo); return true; } },
      open: openRepository,
      kiro() { throw Error("Single-turn fallback is disabled"); },
      goal: (file, permit, observe) => kiroGoalEditor(file, permit, observe, async (req, prompt, grant) => {
        assert.ok(await grant(req.signal));
        turns.push(turns.length + 1);
        if (turns.length === 3) assert.match(prompt, /"outstandingLines":\[4\]/);
        return JSON.stringify(replies.shift());
      }),
      ollama: (file, permit) => ({ billing: "offline", async run(req) {
        assert.ok(await permit(req.signal));
        assert.equal(file.source, original);
        return { kind: "replacement", text: "新しい文章\n" };
      } }),
    }, { submit: submitGitHub, async credential() { credentials++; return token; } });
    bridge.attach(server);
    try {
      const result = await channel.call("session.open", { names, revision, kiro: guided, allowDraftPR: true }, t.signal) as { launch: string };
      const login = await app.request(origin + "/api/session", {
        method: "POST", headers: { ...appHeaders, authorization: "Bearer " + result.launch },
      });
      assert.equal(login.status, 204);
      const headers = { ...appHeaders, "Idempotency-Key": randomUUID(),
        "X-Iris-Session": login.headers.get("X-Iris-Session")!, cookie: login.headers.getSetCookie()[0].split(";")[0] };
      const api = (path: string, body?: object) => app.request(origin + "/api/" + path, {
        method: body ? "POST" : "GET", headers, ...(body && { body: JSON.stringify(body) }),
      });
      const current = async () => ((await (await api("runs")).json()) as ReviewRun[])[0];
      assert.equal((await (await api("config")).json() as { allowDraftPR: boolean }).allowDraftPR, true);
      const start = await api("runs", { repoId: repo.id, baseSha: repo.sha, ...(guided
        ? { path: "README.md", harness: "kiro-cli", instruction: "README.mdに対して全行英語にして" }
        : { path: "docs/intro.md", harness: "ollama", instruction: "Change the introduction" }) });
      assert.equal(start.status, 201);
      let run = await current();
      while (run.state === "running") { await pause(25, undefined, { signal: t.signal }); run = await current(); }
      if (mode === "stalled") {
        assert.deepEqual(turns, [1, 2, 3]);
        assert.equal(run.state, "failed");
        assert.equal(run.failure, "incomplete");
        assert.equal(run.goal?.stage, "incomplete");
        assert.equal(run.goal?.remaining, 1);
        assert.ok(!run.headSha && !run.patch && !run.publishHead);
        assert.equal(run.checks.length, 1);
        assert.equal(removed.size, 2);
        assert.equal((await pool.query("SELECT FROM iris_reviews")).rowCount, 0);
        assert.equal((await pool.query("SELECT FROM iris_review_goals")).rowCount, 0);
        assert.deepEqual(pushes, []);
        assert.equal(credentials, 0);
        return;
      }
      if (guided) {
        assert.deepEqual(turns, [1, 2, 3, 4]);
        assert.equal(run.goal?.stage, "met");
        assert.equal(run.goal?.remaining, 0);
        assert.equal(run.goal?.turn, 4);
        assert.deepEqual(run.goal.criteria, ["No untranslated text"]);
      }
      assert.equal(run.state, "succeeded");
      assert.equal(removed.size, 3);
      const fresh = connect();
      try {
        const [archived] = await history(fresh, [repo]);
        assert.ok(archived.archived && archived.readOnly);
        assert.deepEqual(archived.goal, run.goal);
      } finally { await fresh.end(); }
      assert.ok(run.publishHead && run.headSha && run.patch?.includes(guided ? "+Last line" : "+新しい文章"));
      const head = run.publishHead, sha = run.headSha;
      const posts = mockGitHub(t, source, { repo: repo.name, repoId: repo.id, branch: repo.branch, baseSha: repo.sha, sha, head });
      const payload = { action: "publish-draft", repo: repo.name, repoId: repo.id, branch: repo.branch, baseSha: repo.sha,
        headSha: sha, head, ciRunId: run.checks.at(-1)!.runId };
      const endpoint = "runs/" + run.id + "/publish";
      assert.equal((await api(endpoint, { ...payload, ciRunId: randomUUID() })).status, 409);
      assert.equal(credentials, 0);
      const responses = await Promise.all([api(endpoint, payload), api(endpoint, payload)]);
      assert.deepEqual(responses.map(r => r.status).sort(), [204, 409]);
      assert.equal((await api(endpoint, payload)).status, 409);
      assert.deepEqual((await current()).publication, { status: "created", head, number: 12 });
      assert.equal(credentials, 1);
      assert.equal(posts(), 1);
      assert.deepEqual(pushes, [sha + ":refs/heads/" + head]);
      assert.equal(git(source, "rev-parse", "refs/heads/" + repo.branch), repo.sha);
      assert.equal(git(source, "rev-parse", "refs/heads/" + head), sha);
      assert.deepEqual((await pool.query("SELECT status, pull_number::int AS pr FROM iris_publications")).rows,
        [{ status: "created", pr: 12 }]);
    } finally {
      await bridge.close();
      channel.close();
      await Promise.all([tools.close(), sandbox.close()]);
    }
  });
});
