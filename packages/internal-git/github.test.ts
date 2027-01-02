import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Checks, Draft } from "./draft.ts";
import { githubTransport } from "./github.ts";
import { submissions } from "./submission.ts";

const approved: Draft = {
  ownerId: "23", taskId: "task-1", runId: "run-1", attempt: 1, sha: "b".repeat(40),
  repoId: 42, repo: "lab/sample", branch: "main", baseSha: "a".repeat(40),
  ciRunId: "ci-1", ciJobId: "job-1", workflowSha: "c".repeat(40), tests: 2,
};
const { ownerId, taskId, runId, attempt, sha, repoId, repo, branch, baseSha, workflowSha, tests } = approved;
const head = "iris/" + createHash("sha256").update(JSON.stringify([ownerId, repoId, runId, attempt, sha])).digest("hex");
const root = "/repos/" + repo;
const refs = root + "/git/ref/heads/";
const user = { id: 23, login: "operator", type: "User" };
const project = { id: repoId, full_name: repo };
const responses = {
  user,
  meta: { ...project, name: "sample", owner: { id: 11, type: "Organization", login: "lab" },
    private: false, visibility: "public", disabled: false, archived: false, fork: false,
    default_branch: branch, permissions: { pull: true, push: true } },
  base: { ref: "refs/heads/" + branch, object: { type: "commit", sha: baseSha } },
  head: { ref: "refs/heads/" + head, object: { type: "commit", sha } },
  pull: { number: 17, state: "open", draft: true, user: { ...user }, html_url: "https://github.com/lab/sample/pull/17",
    base: { ref: branch, sha: baseSha, repo: { ...project } }, head: { ref: head, sha, repo: { ...project } } },
};
const checks: Checks = {
  async canWrite() { return true; },
  async current() {
    return { run: { ownerId, taskId, runId, attempt, sha, baseSha, state: "succeeded" },
      target: { repoId, repo, branch, baseSha }, headSha: sha,
      ci: { sha, runId: approved.ciRunId, jobId: approved.ciJobId, workflowSha, conclusion: "success", tests, passed: tests, exit: 0 } };
  },
};

type Change = (data: typeof responses) => void;
function setup(options: { round?: number; change?: Change; consumed?: Draft; failure?: "publish" | "post" | "exists" } = {}) {
  const events: string[] = [], published: unknown[] = [], posts: unknown[] = [];
  const signal = new AbortController().signal;
  let round = 0, consumed = false;
  const transport = githubTransport(approved, {
    async request(method, path, until, body) {
      events.push(method + " " + path);
      if (path === "/user") round++;
      const data = structuredClone(responses);
      if (round === options.round) options.change?.(data);
      if (method === "POST") {
        posts.push(body);
        if (options.failure === "post") throw Error("lost response");
        return data.pull;
      }
      assert.equal(body, undefined);
      assert.ok(!until.aborted);
      if (path === "/user") return data.user;
      if (path === root) return data.meta;
      if (path === refs + branch) return data.base;
      if (path === refs + head) return data.head;
      throw Error("Unexpected GitHub path");
    },
    async publish(request) {
      events.push("publish");
      published.push(request);
      if (options.failure === "publish") throw Error("lost response");
      return options.failure === "exists" ? "exists" : "created";
    },
  });
  const draft = options.consumed ?? approved;
  const api = submissions({ checks, transport, async consume() {
    if (consumed) return;
    consumed = true;
    return draft;
  } });
  return { events, published, posts, submit: () => api.submit("approval", draft.ownerId, signal) };
}

test("GitHub verifies both tips and the actor before opening only the approved local Draft PR", async () => {
  const { events, published, posts, submit } = setup();
  assert.deepEqual(await submit(), { status: "created", head, number: 17 });
  const base = ["GET /user", "GET " + root, "GET " + refs + branch];
  const both = [...base, "GET " + refs + head];
  assert.deepEqual(events, [...base, "publish", ...both, ...both, ...both, "POST " + root + "/pulls"]);
  assert.deepEqual(published, [{ actorId: ownerId, repoId, repo, base: branch, baseSha, head, headSha: sha, onlyIfAbsent: true }]);
  const { title, body } = posts[0] as Record<string, unknown>;
  assert.ok(typeof title === "string" && title.trim() && typeof body === "string" && body.trim());
  assert.deepEqual(posts, [{ title, body, head, base: branch, draft: true, maintainer_can_modify: false }]);
});

test("an unrelated consumed approval or mismatched GitHub identity cannot authorize publication", async () => {
  for (const delta of [{ ownerId: "24" }, { repoId: 43 }, { repo: "other/sample" }, { branch: "dev" },
    { baseSha: "d".repeat(40) }, { sha: "e".repeat(40) }, { runId: "other" }]) {
    const api = setup({ consumed: { ...approved, ...delta } });
    assert.notEqual((await api.submit()).status, "created");
    assert.equal(api.published.length + api.posts.length, 0);
  }
  const invalid: Change[] = [
    d => d.user.id++, d => d.user.type = "Bot", d => d.meta.id++, d => d.meta.owner.login = "other",
    d => d.meta.full_name = "other/sample", d => d.meta.fork = true, d => d.meta.private = true,
    d => d.meta.archived = true, d => d.meta.permissions.push = false, d => d.meta.default_branch = "dev",
    d => d.base.object.sha = sha, d => d.base.object.type = "tag", d => d.base.ref = "refs/tags/main",
  ];
  for (const change of invalid) {
    const api = setup({ round: 1, change });
    assert.equal((await api.submit()).status, "branch_unknown");
    assert.equal(api.published.length + api.posts.length, 0);
  }
});

test("identity, permission and ref drift at any post-publication check prevent the POST", async () => {
  const invalid: Change[] = [
    d => d.user.id++, d => d.meta.permissions.push = false, d => d.meta.id++, d => d.base.object.sha = sha,
    d => d.head.object.sha = baseSha, d => d.head.object.type = "tag", d => d.head.ref = "refs/heads/other",
  ];
  for (const round of [2, 3, 4]) for (const change of invalid) {
    const api = setup({ round, change });
    assert.notEqual((await api.submit()).status, "created");
    assert.equal(api.published.length, 1);
    assert.equal(api.posts.length, 0);
  }
});

test("foreign or stale Draft responses, including a same-name fork, are never confirmed", async () => {
  const invalid: Change[] = [
    d => d.pull.user.id++, d => d.pull.draft = false, d => d.pull.state = "closed",
    d => d.pull.base.sha = sha, d => d.pull.head.sha = baseSha, d => d.pull.base.ref = "other",
    d => d.pull.head.ref = "other", d => d.pull.base.repo.id++, d => d.pull.head.repo.id++,
    d => d.pull.head.repo.full_name = "fork/sample", d => d.pull.html_url = "https://github.com/fork/sample/pull/17",
  ];
  for (const change of invalid) {
    const api = setup({ round: 4, change });
    assert.deepEqual(await api.submit(), { status: "draft_unknown", head });
    assert.equal(api.posts.length, 1);
  }
});

test("an existing branch or lost response never triggers another write", async () => {
  for (const failure of ["exists", "publish", "post"] as const) {
    const api = setup({ failure });
    const status = { exists: "branch_exists", publish: "branch_unknown", post: "draft_unknown" }[failure];
    assert.deepEqual(await api.submit(), { status, head });
    assert.deepEqual(await api.submit(), { status: "denied" });
    assert.equal(api.published.length, 1);
    assert.equal(api.posts.length, Number(failure === "post"));
  }
});
