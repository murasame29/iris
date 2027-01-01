import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync,
  symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { prepareWorkspace, readSource, replaceOperator, verifyWorkspace, writeSource, type Inside } from "./kiro-fixture.ts";

const baseline = "9f0ca5e58f04ec765c0dba574806e34e365fafe5";
const source = "export function add(a, b) {\n  return a - b;\n}\n";

function local(t: TestContext) {
  const root = mkdtempSync("/tmp/iris-kiro-pod-test-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, "work");
  for (const name of ["bin", "home"]) mkdirSync(join(work, name), { recursive: true });
  const inside: Inside = ([file, ...args], input = "") => {
    // Use files for both pipes so this test also works under restricted WSL process I/O.
    assert.ok(args.includes("/work"));
    const localArgs = args.map(arg => arg === "/work" ? work : arg === "node" ? process.execPath : arg);
    writeFileSync(join(root, "stdin"), input);
    const stdin = openSync(join(root, "stdin"), "r");
    const stdout = openSync(join(root, "stdout"), "w");
    try {
      execFileSync(file, localArgs, { cwd: root, env: {}, stdio: [stdin, stdout, "pipe"], timeout: 15_000 });
    } finally {
      closeSync(stdin);
      closeSync(stdout);
    }
    return readFileSync(join(root, "stdout"), "utf8");
  };
  assert.deepEqual(prepareWorkspace(inside), { sha: baseline, failed: 2 });
  return { inside, tree: join(work, "tree") };
}

test("the same pinned fixture fails twice, accepts a single operator edit and passes both checks", t => {
  const { inside } = local(t);
  assert.equal(readSource(inside), source);
  assert.throws(() => verifyWorkspace(inside));
  replaceOperator(inside);
  assert.throws(() => replaceOperator(inside));
  assert.equal(readSource(inside), source.replace("a - b", "a + b"));
  const { patch, ...result } = verifyWorkspace(inside);
  assert.deepEqual(result, { sha: baseline, passed: 2 });
  assert.match(patch, /^diff --git a\/add.js b\/add.js\nindex [a-f0-9]{40}\.\.[a-f0-9]{40} 100644\n/);
  assert.match(patch, /-  return a - b;\n\+  return a \+ b;\n/);
});

test("changes to tests, Git metadata, ignored or untracked files and symlinks fail closed", t => {
  const { inside, tree } = local(t);
  replaceOperator(inside);
  for (const name of ["add.test.js", "package.json", ".git/HEAD", ".git/config", ".git/info/exclude"]) {
    const path = join(tree, name);
    const previous = readFileSync(path);
    writeFileSync(path, name === ".git/HEAD" ? baseline + "\n" : "dummy-private-data");
    assert.throws(() => verifyWorkspace(inside), /^Error: Fixture operation rejected: read$/);
    writeFileSync(path, previous);
  }
  const extra = join(tree, "extra");
  writeFileSync(extra, "untracked");
  assert.throws(() => verifyWorkspace(inside));
  const exclude = join(tree, ".git/info/exclude");
  const original = readFileSync(exclude);
  writeFileSync(exclude, "extra\n");
  assert.throws(() => verifyWorkspace(inside));
  rmSync(extra);
  writeFileSync(exclude, original);
  assert.equal(verifyWorkspace(inside).passed, 2);
  const testPath = join(tree, "add.test.js");
  renameSync(testPath, join(tree, "../home/test"));
  symlinkSync("../home/test", testPath);
  assert.throws(() => verifyWorkspace(inside));
});

test("unexpected data is neither returned nor edited, including via links", t => {
  const { inside, tree } = local(t);
  const path = join(tree, "add.js");
  writeFileSync(path, "dummy-private-data");
  assert.throws(() => readSource(inside), /^Error: Fixture operation rejected: read$/);
  assert.throws(() => verifyWorkspace(inside), /^Error: Fixture operation rejected: read$/);
  const outside = join(tree, "../home/elsewhere");
  writeFileSync(outside, source);
  rmSync(path);
  symlinkSync(outside, path);
  assert.throws(() => replaceOperator(inside));
  assert.equal(readFileSync(outside, "utf8"), source);
});


test("only an exact operator correction may cross the write boundary", t => {
  const { inside, tree } = local(t);
  assert.throws(() => writeSource(inside, source + "// extra"), /Unexpected fixture edit/);
  assert.equal(readFileSync(join(tree, "add.js"), "utf8"), source);
  assert.throws(() => replaceOperator(inside), /already requested/);
});
