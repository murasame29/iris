import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { submitGitHub } from "../../packages/internal-git/publish.ts";
import { openRepository } from "../../packages/internal-git/repository.ts";
import { fixture, git, mockGitHub, original, token } from "../../packages/internal-git/test-origin.ts";
import { withTestDatabase } from "../../packages/tasks/test-database.ts";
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
test("resident edit through publication creates exactly one Git branch and records its PR number", integration, async t => {
  const { input, pushes, source } = fixture(t);
  const repo = { ...input, ownerId: "17", canPush: true };
  const names = [repo.name];
  const revision = "a".repeat(40), origin = "http://" + host;
  const appHeaders = { host, origin, "content-type": "application/json" };
  let credentials = 0;
  const removed = new Set<string>();
  await withTestDatabase(async pool => {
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
    const tools = localTools(names, false, channel.call, {
      catalog: { async list() { return [repo]; }, async current(r) { assert.deepEqual(r, repo); return true; } },
      open: openRepository,
      kiro() { throw Error("Kiro disabled"); },
      ollama: (file, permit) => ({ billing: "offline", async run(req) {
        assert.ok(await permit(req.signal));
        assert.equal(file.source, original);
        return { kind: "replacement", text: "新しい文章\n" };
      } }),
    }, { submit: submitGitHub, async credential() { credentials++; return token; } });
    bridge.attach(server);
    try {
      const result = await channel.call("session.open", { names, revision, kiro: false, allowDraftPR: true }, t.signal) as { launch: string };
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
      const start = await api("runs", { repoId: repo.id, baseSha: repo.sha, path: "docs/intro.md",
        harness: "ollama", instruction: "Change the introduction" });
      assert.equal(start.status, 201);
      let run = await current();
      while (run.state === "running") { await pause(25, undefined, { signal: t.signal }); run = await current(); }
      assert.equal(run.state, "succeeded");
      assert.equal(removed.size, 3);
      assert.ok(run.publishHead && run.headSha && run.patch?.includes("+新しい文章"));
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
