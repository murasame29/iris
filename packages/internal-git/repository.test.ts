import assert from "node:assert/strict";
import childProcess, { execFileSync, type SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openRepository } from "./repository.ts";

const repo = { id: 42, name: "iris-lab/sample", branch: "default/branch", sha: "1".repeat(40) };
const url = "https://github.com/iris-lab/sample.git";
const signal = new AbortController().signal;
const original = "元の文章\n";

function git(cwd: string, ...args: string[]) {
  return execFileSync("/usr/bin/git", ["--git-dir=.", "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=Iris", "-c", "user.email=iris@example.invalid", ...args], {
    cwd, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
    env: { PATH: "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: "", GIT_ATTR_NOSYSTEM: "1" },
  }).trim();
}

function fixture(t: TestContext, extra: Record<string, string | Buffer> = {}) {
  const source = mkdtempSync(join(tmpdir(), "iris-origin-"));
  t.after(() => rmSync(source, { force: true, recursive: true }));
  git(source, "init", "--bare", "--object-format=sha1", "--template=", "-b", repo.branch);
  function add(path: string, data: string | Buffer, mode = "100644") {
    writeFileSync(join(source, "input"), data);
    const sha = git(source, "hash-object", "-w", "--no-filters", "input");
    git(source, "update-index", "--add", "--cacheinfo", mode + "," + sha + "," + path);
  }
  add("docs/intro.md", original);
  add("src/index.ts", "throw Error('never executed');\n");
  add("tools/test.js", "throw Error('never executed');\n", "100755");
  add("link.md", "docs/intro.md", "120000");
  add(".gitattributes", "*.md -diff filter=untrusted text eol=crlf\n");
  git(source, "update-index", "--add", "--cacheinfo", "160000," + repo.sha + ",submodule.js");
  for (const [path, data] of Object.entries(extra)) add(path, data);
  const sha = git(source, "commit-tree", git(source, "write-tree"), "-m", "Start");
  git(source, "update-ref", "refs/heads/" + repo.branch, sha);

  const roots: string[] = [];
  const spawn = childProcess.spawn;
  // Replace only the remote in the test process. The actual shallow fetch uses a disposable local origin.
  t.mock.method(childProcess, "spawn", (program: string, args: string[], opts: SpawnOptions) => {
    assert.equal(program, "/usr/bin/prlimit");
    assert.equal(opts.detached, true);
    assert.equal(opts.stdio, "ignore");
    assert.equal(typeof opts.cwd, "string");
    const root = String(opts.cwd);
    roots.push(root);
    assert.equal(opts.env?.HOME, root);
    assert.equal(opts.env?.GIT_ALLOW_PROTOCOL, "https");
    assert.equal(opts.env?.GIT_TERMINAL_PROMPT, "0");
    assert.equal(opts.env?.GIT_CONFIG_GLOBAL, "/dev/null");
    assert.equal(opts.env?.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(opts.env?.GITHUB_TOKEN, undefined);
    assert.equal(opts.env?.HTTPS_PROXY, undefined);
    assert.equal(opts.env?.GIT_CONFIG_COUNT, undefined);
    for (const option of ["--depth=1", "--no-tags", "--no-recurse-submodules", "http.followRedirects=false",
      "credential.helper=", "core.hooksPath=/dev/null", "--fsize=33554432"]) assert.ok(args.includes(option));
    assert.deepEqual(args.slice(-2), [url, "refs/heads/default/branch:refs/heads/iris"]);
    mkdirSync(join(root, "hooks"));
    writeFileSync(join(root, "hooks/reference-transaction"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    return spawn(program, [...args.slice(0, -2), source, args.at(-1)!], {
      ...opts, env: { ...opts.env, GIT_ALLOW_PROTOCOL: "file" },
    });
  });
  return { input: { ...repo, sha }, roots };
}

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
