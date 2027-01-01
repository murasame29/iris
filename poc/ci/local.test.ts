import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowed, git as localGit, runProbe } from "./local.ts";
import { accepted, verify } from "./verify.ts";

test("task Git accepts the fix, rejects a workflow change and restores the exact commit", () => {
  const { broken, fixed, empty, skipped, restored, workflowRejected, staleRejected } = runProbe();
  assert.equal(broken.status, "failed");
  assert.equal(broken.tests, 2);
  assert.equal(broken.passed, 0);
  assert.notEqual(broken.sha, fixed.sha);
  assert.equal(accepted(fixed, fixed), true);
  assert.equal(accepted(restored, restored), true);
  assert.equal(restored.sha, fixed.sha);
  assert.notEqual(restored.runId, fixed.runId);
  assert.deepEqual(restored.log, fixed.log);
  assert.equal(empty.exit, 0);
  assert.equal(empty.tests, 0);
  assert.equal(empty.status, "empty");
  assert.equal(accepted(empty, empty), false);
  assert.equal(skipped.status, "skipped");
  assert.equal(accepted(skipped, skipped), false);
  assert.equal(staleRejected, true);
  assert.equal(workflowRejected, true);
});

test("an incomplete or unrelated report cannot satisfy this run", () => {
  const expected = { sha: "a".repeat(40), runId: "run-2" };
  const good = { ...expected, status: "passed" as const, tests: 2, passed: 2, exit: 0, log: [] };
  assert.equal(accepted(expected, undefined), false);
  for (const patch of [
    { sha: "b".repeat(40) }, { runId: "run-1" }, { exit: 1 }, { exit: null },
    { tests: 0 }, { passed: 1 }, { status: "skipped" as const },
  ]) assert.equal(accepted(expected, { ...good, ...patch }), false);
});

test("local verification rejects changed bytes, matching symlinks and non-files for every input", t => {
  const cwd = mkdtempSync(join(tmpdir(), "iris-inputs-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const original = (name: string) => join(import.meta.dirname, "../../fixtures/add", name);
  const names = ["add.js", "add.test.js", "package.json"];
  for (const name of names) copyFileSync(original(name), join(cwd, name));
  localGit(cwd, "init", "-q", "-b", "main");
  localGit(cwd, "add", ".");
  localGit(cwd, "commit", "-q", "-m", "Baseline");
  for (const name of names) {
    const path = join(cwd, name);
    const bytes = readFileSync(path);
    bytes[bytes.length - 1] = 32; // Same length, only the trailing newline changed.
    writeFileSync(path, bytes);
    assert.throws(() => verify(cwd, "changed"), /Unexpected fixture content/);
    rmSync(path);
    symlinkSync(original(name), path);
    assert.throws(() => verify(cwd, "link"), { code: "ELOOP" });
    rmSync(path);
    mkdirSync(path);
    assert.throws(() => verify(cwd, "directory"), /Invalid fixture file/);
    rmSync(path, { recursive: true });
    copyFileSync(original(name), path);
  }
});

test("the broker rejects test edits, symlinks, and executable files before push", () => {
  const cwd = mkdtempSync(join(tmpdir(), "iris-tree-"));
  const git = (...args: string[]) => localGit(cwd, ...args).trim();
  const file = join(cwd, "add.js");
  const tests = join(cwd, "add.test.js");
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(file, "original");
    writeFileSync(tests, "trusted");
    git("add", ".");
    const base = git("write-tree");
    const canPublish = () => {
      git("add", ".");
      return allowed(cwd, base, git("write-tree"));
    };
    writeFileSync(file, "candidate");
    assert.equal(canPublish(), true);
    writeFileSync(tests, "rewritten");
    assert.equal(canPublish(), false);
    writeFileSync(tests, "trusted");
    chmodSync(file, 0o755);
    assert.equal(canPublish(), false);
    rmSync(file);
    symlinkSync("add.test.js", file);
    assert.equal(canPublish(), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
