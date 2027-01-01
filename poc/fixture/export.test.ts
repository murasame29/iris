import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { git } from "../ci/local.ts";
import { prepareFixture } from "./export.ts";

test("a standalone bundle always restores the same broken fixture without Iris history", t => {
  const dir = mkdtempSync(join(tmpdir(), "iris-bundle-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bundle = join(dir, "add.bundle");
  const { sha, ...result } = prepareFixture(bundle);
  assert.equal(sha, "9f0ca5e58f04ec765c0dba574806e34e365fafe5");
  assert.deepEqual(result, { exported: true, tests: 2, failed: 2 });
  assert.deepEqual(prepareFixture(), { sha, ...result, exported: false });
  assert.equal(statSync(bundle).mode & 0o077, 0);
  git(dir, "clone", bundle, "repo");
  const repo = join(dir, "repo");
  assert.equal(git(repo, "rev-list", "--all").trim(), sha);
  assert.equal(git(repo, "log", "-1", "--format=%ae %ce").trim(), "iris@example.invalid iris@example.invalid");
  assert.equal(git(repo, "status", "--porcelain"), "");
  assert.equal(git(repo, "ls-files"), "add.js\nadd.test.js\npackage.json\n");
});

test("fixture export cannot overwrite an existing file or follow a final symlink", t => {
  const dir = mkdtempSync(join(tmpdir(), "iris-bundle-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "existing.bundle");
  const link = join(dir, "link.bundle");
  writeFileSync(file, "keep");
  symlinkSync(file, link);
  for (const path of [file, link]) assert.throws(() => prepareFixture(path), { code: "EEXIST" });
  assert.equal(readFileSync(file, "utf8"), "keep");
  assert.throws(() => prepareFixture(join(dir, "other.txt")), /bundle path/);
});
