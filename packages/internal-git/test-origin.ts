import assert from "node:assert/strict";
import childProcess, { execFileSync, type SpawnOptions } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { TestContext } from "node:test";

export const repo = { id: 42, name: "iris-lab/sample", branch: "default/branch", sha: "1".repeat(40) };
export const url = "https://github.com/iris-lab/sample.git";
export const original = "元の文章\n";
export const token = "gho_" + "a".repeat(36);
const auth = Buffer.from("x-access-token:" + token).toString("base64");

export function git(cwd: string, ...args: string[]) {
  return execFileSync("/usr/bin/git", ["--git-dir=.", "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=Iris", "-c", "user.email=iris@example.invalid", ...args], {
    cwd, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
    env: { PATH: "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: "", GIT_ATTR_NOSYSTEM: "1" },
  }).trim();
}

export function fixture(t: TestContext, extra: Record<string, string | Buffer> = {}) {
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
  const pushes: string[] = [];
  const mock = { output: "", stall: false };
  const spawn = childProcess.spawn;
  // Replace only the remote in the test process. The actual shallow fetch uses a disposable local origin.
  t.mock.method(childProcess, "spawn", (program: string, args: string[], opts: SpawnOptions) => {
    assert.equal(program, "/usr/bin/prlimit");
    assert.equal(opts.detached, true);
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
    if (args.includes("push")) {
      const refspec = args.at(-1)!;
      pushes.push(refspec);
      assert.match(refspec, /^[0-9a-f]{40}:refs\/heads\/iris\/[0-9a-f]{64}$/);
      assert.equal(args.at(-2), url);
      assert.deepEqual(opts.stdio, ["ignore", "pipe", "ignore"]);
      assert.equal(opts.env?.GIT_CONFIG_COUNT, "1");
      assert.equal(opts.env?.GIT_CONFIG_KEY_0, "http." + url + ".extraHeader");
      assert.equal(opts.env?.GIT_CONFIG_VALUE_0, "Authorization: Basic " + auth);
      for (const option of ["--porcelain", "--force-with-lease=" + refspec.split(":")[1] + ":",
        "--no-follow-tags", "--no-recurse-submodules", "--no-verify", "http.followRedirects=false",
        "credential.helper=", "core.hooksPath=/dev/null"]) assert.ok(args.includes(option));
      const env: NodeJS.ProcessEnv = { ...opts.env, GIT_ALLOW_PROTOCOL: "file" };
      for (const key of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) delete env[key];
      const local = { ...opts, env };
      const snapshot = JSON.stringify([args, local, readFileSync(join(root, "config"), "utf8")]);
      assert.ok(!snapshot.includes(token) && !snapshot.includes(auth));
      if (mock.stall) return spawn("/usr/bin/sleep", ["10"], local);
      if (mock.output) return spawn("/usr/bin/printf", ["%s", mock.output], local);
      const child = spawn(program, [...args.slice(0, -2), source, refspec], local);
      // Restore the transport label only. Leave Git's status line and exit code untouched.
      const raw = child.stdout!, stdout = new PassThrough();
      let status = "";
      raw.setEncoding("utf8").on("data", chunk => { status += chunk; });
      raw.once("end", () => stdout.end(status.replace("To " + source + "\n", "To " + url + "\n")));
      return Object.assign(child, { stdout });
    }
    assert.equal(opts.stdio, "ignore");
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
  return { input: { ...repo, sha }, roots, source, pushes, mock };
}

export function mockGitHub(t: TestContext, source: string, refs: {
  repo: string; repoId: number; branch: string; baseSha: string; head: string; sha: string;
}) {
  const { repo, repoId, branch, baseSha, head, sha } = refs;
  const root = "https://api.github.com/repos/" + repo;
  const user = { id: 17, type: "User", login: "operator" };
  const project = { id: repoId, full_name: repo };
  let posts = 0;
  t.mock.method(globalThis, "fetch", async (target: string, opts: RequestInit) => {
    assert.equal(opts.redirect, "error");
    assert.equal(new Headers(opts.headers).get("Authorization"), "Bearer " + token);
    if (opts.method === "POST") {
      posts++;
      assert.equal(target, root + "/pulls");
      const body = JSON.parse(String(opts.body));
      assert.ok(body.draft === true && body.head === head && body.base === branch);
      assert.equal(git(source, "rev-parse", "refs/heads/" + head), sha);
      assert.equal(git(source, "rev-parse", "refs/heads/" + branch), baseSha);
      return Response.json({ number: 12, state: "open", draft: true, user, html_url: "https://github.com/" + repo + "/pull/12",
        head: { ref: head, sha, repo: project }, base: { ref: branch, sha: baseSha, repo: project } }, { status: 201 });
    }
    assert.equal(opts.method, "GET");
    if (target === "https://api.github.com/user") return Response.json(user);
    if (target === root) return Response.json({ ...project, name: "sample", owner: { login: "iris-lab" },
      default_branch: branch, private: false, visibility: "public", archived: false, disabled: false, fork: false,
      permissions: { pull: true, push: true } });
    assert.ok([branch, head].some(name => target === root + "/git/ref/heads/" + name));
    const ref = "refs/heads/" + target.slice((root + "/git/ref/heads/").length);
    return Response.json({ ref, object: { type: "commit", sha: git(source, "rev-parse", ref) } });
  });
  return () => posts;
}
