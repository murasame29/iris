import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createWorkspace } from "./workspace.ts";

const base = "9f0ca5e58f04ec765c0dba574806e34e365fafe5";
const before = "29b385181d203ecb3e293909118bd66d5321dad4";
const after = "7d658310b0d95fd8c4981c2cc0fad840aebd6a20";
const original = "export function add(a, b) {\n  return a - b;\n}\n";
const fixed = original.replace("a - b", "a + b");
const wrong = original.replace("a - b", "a * b");
const patch = [
  "diff --git a/add.js b/add.js", "index " + before + ".." + after + " 100644",
  "--- a/add.js", "+++ b/add.js", "@@ -1,3 +1,3 @@", " export function add(a, b) {",
  "-  return a - b;", "+  return a + b;", " }", "",
].join("\n");

function setup(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), "iris-workspace-test-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  try {
    const workspace = createWorkspace();
    t.after(workspace.close);
    const entries = readdirSync(temp);
    assert.equal(entries.length, 1);
    return { ...workspace, root: join(temp, entries[0]) };
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
}

test("the pinned three-file baseline restores an exact diff without any checkout", t => {
  const { baseSha, root, commit, review, close } = setup(t);
  assert.equal(baseSha, base);
  assert.equal(statSync(root).mode & 0o077, 0);
  assert.throws(() => review(base));
  const headSha = commit(baseSha, fixed);
  assert.match(headSha, /^[a-f0-9]{40}$/);
  for (const path of [".git", "index", "add.js", "add.test.js", "package.json", "stdin"]) {
    assert.equal(existsSync(join(root, path)), false);
  }
  assert.deepEqual(review(headSha), { baseSha, headSha, patch });
  assert.deepEqual(review(headSha), { baseSha, headSha, patch });
  close();
  close();
  assert.equal(existsSync(root), false);
  assert.throws(() => review(headSha));
  assert.throws(() => commit(headSha, wrong));
});

test("only an exact allowed edit against the latest full SHA can advance the branch", t => {
  const { commit, review } = setup(t);
  for (const source of [original, fixed + " ", fixed.replaceAll("\n", "\r\n"), "throw Error('private')"]) {
    assert.throws(() => commit(base, source));
  }
  const first = commit(base, wrong);
  assert.match(review(first).patch, /\+  return a \* b;/);
  assert.throws(() => commit(first, wrong));
  for (const revision of [base, first.slice(0, 8), "0".repeat(40), "HEAD", "--help", first + "^", first + "\n"]) {
    assert.throws(() => commit(revision, fixed));
    assert.throws(() => review(revision));
  }
  const second = commit(first, fixed);
  assert.throws(() => review(first));
  assert.throws(() => commit(first, wrong));
  assert.deepEqual(review(second), { baseSha: base, headSha: second, patch });
});

test("a changed branch, detached HEAD, local settings or substituted blob invalidate the review", t => {
  const { root, commit, review } = setup(t);
  const head = commit(base, fixed);
  for (const [file, content] of [["refs/heads/main", base + "\n"], ["HEAD", head + "\n"], ["config", "[core]\nbare=true\n"]]) {
    const path = join(root, file);
    const saved = readFileSync(path);
    writeFileSync(path, content);
    assert.throws(() => review(head));
    assert.throws(() => commit(head, wrong));
    writeFileSync(path, saved);
  }
  const blob = (sha: string) => join(root, "objects", sha.slice(0, 2), sha.slice(2));
  rmSync(blob(after));
  copyFileSync(blob(before), blob(after));
  assert.throws(() => review(head));
  assert.throws(() => commit(head, wrong));
});

test("operator Git settings, external diff and repository hooks are not used", t => {
  const { root, commit, review } = setup(t);
  const hooks = join(root, "hooks");
  mkdirSync(hooks);
  writeFileSync(join(hooks, "reference-transaction"), "#!/nonexistent/iris-hook\n", { mode: 0o700 });
  const saved = process.env;
  try {
    process.env = { ...saved, GIT_DIR: "/nonexistent", GIT_EXTERNAL_DIFF: "/nonexistent/iris-diff",
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks };
    assert.equal(review(commit(base, fixed)).patch, patch);
  } finally {
    process.env = saved;
  }
});
