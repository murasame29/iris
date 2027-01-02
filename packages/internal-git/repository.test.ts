import assert from "node:assert/strict";
import childProcess, { type SpawnOptions } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { submitGitHub } from "./publish.ts";
import { draftApprovals, type Checks } from "./draft.ts";
import { approvedRefs } from "./submission.ts";
import { openRepository, publishBranch } from "./repository.ts";
import { fixture, git, mockGitHub, original, repo, token, url } from "./test-origin.ts";

const signal = new AbortController().signal;

async function publication(t: TestContext) {
  const fixtureData = fixture(t);
  const { input, roots } = fixtureData;
  const workspace = await openRepository({ ...input, ownerId: "17", canPush: true }, signal);
  t.after(workspace.close);
  const headSha = workspace.commit(input.sha, "docs/intro.md", "変更\n");
  writeFileSync(join(roots[0], "hooks/pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const request = { actorId: "17", repoId: input.id, repo: input.name, base: input.branch, baseSha: input.sha,
    head: "iris/" + "c".repeat(64), headSha, onlyIfAbsent: true } as const;
  return { ...fixtureData, workspace, request };
}

test("one publication approval reaches an actual local Git branch and exactly one mock Draft request", async t => {
  const { workspace, request, source, pushes } = await publication(t);
  const { actorId: ownerId, repoId, repo, base: branch, baseSha, headSha: sha } = request;
  const d = { repoId, repo, ownerId, branch, baseSha, sha, taskId: "t", runId: "r", attempt: 1,
    ciRunId: "c", ciJobId: "j", workflowSha: "f".repeat(40), tests: 2 };
  const { head } = approvedRefs(d);
  const checks: Checks = {
    async canWrite() { return true; },
    async current() {
      const review = workspace.review(sha);
      return { run: { ownerId, taskId: "t", runId: "r", attempt: 1, state: "succeeded", baseSha, sha },
        target: { repoId, repo, branch, baseSha }, headSha: review.headSha,
        ci: { sha, runId: "c", jobId: "j", workflowSha: d.workflowSha, conclusion: "success", exit: 0, tests: 2, passed: 2 } };
    },
  };
  const approvals = draftApprovals(checks);
  assert.ok(approvals.register("publication", d));
  const posts = mockGitHub(t, source, { repo, repoId, branch, baseSha, head, sha });
  const submit = () => submitGitHub({
    workspace, checks, async credential() { return token; },
    async consumePublication(id, actor) {
      const draft = await approvals.consume(id, actor);
      if (draft) return { action: "publish-draft", draft };
    },
  }, d, "publication", ownerId, signal);
  const results = await Promise.all([submit(), submit()]);
  assert.deepEqual(results.find(r => r.status === "created"), { status: "created", head, number: 12 });
  assert.equal(results.filter(r => r.status === "denied").length, 1);
  assert.equal(posts(), 1);
  assert.deepEqual(pushes, [sha + ":refs/heads/" + head]);
});

test("only the reviewed head can create an absent branch and neither identical nor older refs are updated", async t => {
  const { workspace, request, source, pushes, roots } = await publication(t);
  const ref = "refs/heads/" + request.head;
  const config = readFileSync(join(roots[0], "config"));
  const push = () => publishBranch(workspace, request, token, signal);
  assert.equal(await push(), "created");
  assert.equal(git(source, "rev-parse", ref), request.headSha);
  assert.equal(await push(), "exists");
  git(source, "update-ref", ref, request.baseSha);
  assert.equal(await push(), "exists");
  assert.equal(git(source, "rev-parse", ref), request.baseSha);
  assert.equal(git(source, "rev-parse", "refs/heads/" + request.base), request.baseSha);
  assert.equal(git(source, "for-each-ref", "--format=%(refname)").split("\n").length, 2);
  assert.deepEqual(pushes, Array(3).fill(request.headSha + ":" + ref));
  assert.deepEqual(readFileSync(join(roots[0], "config")), config);
});

test("wrong workspace, target, ref syntax, credentials and stale heads cannot launch a push", async t => {
  const { workspace, request, pushes } = await publication(t);
  const deny = { message: "Branch publication not confirmed" };
  assert.ok(!("publishBranch" in workspace));
  await assert.rejects(publishBranch({ ...workspace }, request, token, signal), deny);
  await assert.rejects(publishBranch(workspace, request, token, AbortSignal.abort()), deny);
  for (const credential of ["", "ghp_" + "x".repeat(36), token + "\n", token + "\r\nHeader: injected"]) {
    await assert.rejects(publishBranch(workspace, request, credential, signal), deny);
  }
  for (const bad of [{ actorId: "18" }, { repoId: 1 }, { repo: "owner/another" }, { base: "main" },
    { baseSha: "d".repeat(40) }, { headSha: request.baseSha }, { head: request.base }, { head: "iris/short" },
    { head: request.head + ":main" }, { onlyIfAbsent: false }, { force: true }]) {
    await assert.rejects(publishBranch(workspace, { ...request, ...bad } as typeof request, token, signal), deny);
  }
  workspace.commit(request.headSha, "docs/intro.md", "newer\n");
  await assert.rejects(publishBranch(workspace, request, token, signal), deny);
  workspace.close();
  await assert.rejects(publishBranch(workspace, request, token, signal), deny);
  assert.deepEqual(pushes, []);
});

test("publication requires an explicitly identified writer at open time", async t => {
  const { input, pushes } = fixture(t);
  for (const access of [{}, { ownerId: "17" }, { canPush: true }, { ownerId: "17", canPush: false }]) {
    const ws = await openRepository({ ...input, ...access }, signal);
    t.after(ws.close);
    const headSha = ws.commit(input.sha, "docs/intro.md", "reviewed\n");
    await assert.rejects(publishBranch(ws, { actorId: "17", repoId: input.id, repo: input.name, base: input.branch,
      baseSha: input.sha, head: "iris/" + "c".repeat(64), headSha, onlyIfAbsent: true }, token, signal));
  }
  assert.deepEqual(pushes, []);
});

test("ambiguous output and abort stop without retries or diagnostics", { timeout: 5000 }, async t => {
  const { workspace, request, pushes, mock } = await publication(t);
  const deny = { message: "Branch publication not confirmed" };
  const output = "To " + url + "\n*\t" + request.headSha + ":refs/heads/" + request.head + "\t[new branch]\nDone\n";
  for (const bad of [output.replace(url, "other"), output.replace(request.head, "main"),
    output.replace("Done", "untrusted diagnostic\nDone"), output.replace("[new branch]", "[unexpected]")]) {
    mock.output = bad;
    await assert.rejects(publishBranch(workspace, request, token, signal), deny);
  }
  assert.equal(pushes.length, 4);
  mock.stall = true;
  const control = new AbortController();
  const publishing = publishBranch(workspace, request, token, control.signal);
  await assert.rejects(publishBranch(workspace, request, token, signal), deny);
  assert.throws(() => workspace.commit(request.headSha, "docs/intro.md", "concurrent\n"));
  control.abort(Error(token));
  await assert.rejects(publishing, deny);
  assert.equal(pushes.length, 5);
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) => { assert.equal(ms, 30_000); return timeout(50); });
  await assert.rejects(publishBranch(workspace, request, token, signal), deny);
  assert.equal(pushes.length, 6);
});

test("only small regular UTF-8 text is visible and files is not an authorization list", async t => {
  const { input, roots } = fixture(t, {
    "a.txt": Buffer.alloc(32768, 120), "b.js": "", "tmp.txt": Buffer.alloc(32769),
    "binary.txt": "a\0b", "bad.md": Buffer.of(255), ".github/a.md": "hidden", "foo/.hidden.ts": "hidden",
    "lock.txt": "x", "out/file.txt": "x", "vendor/code.ts": "x", "generated/a.js": "x",
    "secrets.ts": "x", "file.min.js": "x", "key.txt": "x", "src/auth.js": "x",
    "x.json": "x", "sp ace.md": "x", "key-日本語.md": "x",
  });
  const workspace = await openRepository(input, signal);
  t.after(workspace.close);
  assert.deepEqual(workspace.files, ["a.txt", "b.js", "docs/intro.md", "src/index.ts"]);
  assert.equal(workspace.read("a.txt").length, 32768);
  assert.equal(workspace.read("b.js"), "");
  assert.equal(workspace.read("docs/intro.md"), original);
  workspace.files.push("link.md");
  for (const path of ["link.md", "submodule.js", "tools/test.js", "secrets.ts", "../input", ":!a.txt", "docs/intro.md\n"]) {
    assert.throws(() => workspace.read(path));
    assert.throws(() => workspace.commit(input.sha, path, "unauthorized"));
  }
  assert.equal(statSync(roots[0]).mode & 0o077, 0);
  for (const path of ["docs", "src", "link.md", "index", "input", ".git"]) assert.ok(!existsSync(join(roots[0], path)));
  workspace.close();
  workspace.close();
  assert.ok(!existsSync(roots[0]));
  assert.throws(() => workspace.read("a.txt"));
  assert.throws(() => workspace.commit(input.sha, "a.txt", "hello"));
});

test("a repository with no eligible text is rejected and disposed", async t => {
  const { input, roots } = fixture(t, { "docs/intro.md": Buffer.of(255), "src/index.ts": "a\0b" });
  await assert.rejects(openRepository(input, signal), /Public repository unavailable/);
  assert.ok(roots.length === 1 && !existsSync(roots[0]));
});

test("each commit has the real parent and changes only the chosen path, even with attributes and hooks", async t => {
  const { input, roots } = fixture(t);
  const workspace = await openRepository(input, signal);
  t.after(workspace.close);
  const { commit, read, review } = workspace;
  const path = "docs/intro.md";
  assert.throws(() => review(input.sha));
  for (const data of [original, "x\0y", "\ud800", "あ".repeat(10923)]) assert.throws(() => commit(input.sha, path, data));
  const first = commit(input.sha, path, "途中\n");
  assert.equal(git(roots[0], "rev-parse", first + "^"), input.sha);
  assert.equal(read(path), "途中\n");
  assert.match(review(first).patch, /\+途中\n/);
  for (const sha of ["HEAD", first.slice(0, 10), input.sha, first + "^", first + "\n"]) {
    assert.throws(() => commit(sha, path, "attempt"));
    assert.throws(() => review(sha));
  }
  assert.throws(() => commit(first, path, original));
  assert.throws(() => commit(first, path, "途中\n"));
  assert.throws(() => commit(first, "src/index.ts", "second file"));
  const head = commit(first, path, "新しい文章\n");
  assert.throws(() => review(first));
  assert.equal(git(roots[0], "rev-parse", head + "^"), first);
  assert.equal(git(roots[0], "diff-tree", "-r", "--no-commit-id", "--name-only", input.sha, head), path);
  const before = git(roots[0], "rev-parse", input.sha + ":" + path);
  const after = git(roots[0], "rev-parse", head + ":" + path);
  assert.deepEqual(review(head), { baseSha: input.sha, headSha: head, patch:
    "diff --git a/docs/intro.md b/docs/intro.md\nindex " + before + ".." + after + " 100644\n"
    + "--- a/docs/intro.md\n+++ b/docs/intro.md\n@@ -1 +1 @@\n-元の文章\n+新しい文章\n" });
  assert.equal(read(path), "新しい文章\n");
  assert.ok(!existsSync(join(roots[0], "index")));
  assert.ok(!existsSync(join(roots[0], "docs")));
  workspace.close();
  assert.throws(() => review(head));
});

test("a moved upstream branch, changed local metadata, or replaced blob fails closed", async t => {
  const { input, roots } = fixture(t);
  await assert.rejects(openRepository(repo, signal), /Public repository unavailable/);
  assert.ok(!existsSync(roots[0]));
  const workspace = await openRepository(input, signal);
  t.after(workspace.close);
  const head = workspace.commit(input.sha, "docs/intro.md", "modified");
  const root = roots[1];
  for (const [path, data] of [["HEAD", head + "\n"], ["refs/heads/iris", input.sha + "\n"], ["config", "[bogus]\n"]]) {
    const name = join(root, path);
    const saved = readFileSync(name);
    writeFileSync(name, data);
    assert.throws(() => workspace.review(head));
    assert.throws(() => workspace.read("docs/intro.md"));
    assert.throws(() => workspace.commit(head, "docs/intro.md", "another edit"));
    writeFileSync(name, saved);
  }
  const sha = git(root, "rev-parse", head + ":docs/intro.md");
  rmSync(join(root, "objects", sha.slice(0, 2), sha.slice(2)));
  assert.throws(() => workspace.review(head));
  assert.throws(() => workspace.read("docs/intro.md"));
});

test("malformed inputs and pre-cancelled requests do not start a transfer", async t => {
  const spawn = t.mock.method(childProcess, "spawn", () => { throw Error("unexpected transfer"); });
  for (const bad of [{ id: 0 }, { name: "https://github.com/owner/repo" }, { name: "owner/repo.git" },
    { name: "a/b?token=user" }, { name: "a/../b" }, { name: "a/b\n" }, { branch: "main:main" },
    { branch: "../HEAD" }, { branch: "a..b" }, { branch: "--all" }, { sha: "HEAD" }, { sha: "0".repeat(40) }]) {
    await assert.rejects(openRepository({ ...repo, ...bad }, signal));
  }
  await assert.rejects(openRepository(repo, AbortSignal.abort()));
  assert.equal(spawn.mock.callCount(), 0);
});

for (const reason of ["cancel", "timeout"]) {
  test("a fetch stops and removes its directory on " + reason, { timeout: 5000 }, async t => {
    const control = new AbortController();
    const spawn = childProcess.spawn;
    const timeout = AbortSignal.timeout;
    let root = "";
    if (reason === "timeout") t.mock.method(AbortSignal, "timeout", () => timeout(50));
    t.mock.method(childProcess, "spawn", (_program: string, _args: string[], opts: SpawnOptions) => {
      root = String(opts.cwd);
      if (reason === "cancel") setImmediate(() => control.abort(Error("do not expose")));
      return spawn("/usr/bin/sleep", ["10"], opts);
    });
    await assert.rejects(openRepository(repo, control.signal), /^Error: Public repository unavailable$/);
    assert.ok(root && !existsSync(root));
  });
}
