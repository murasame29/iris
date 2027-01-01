import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../ci/local.ts";
import { verify } from "../ci/verify.ts";

const files = ["add.js", "add.test.js", "package.json"];
const fixture = join(import.meta.dirname, "../../fixtures/add");

// Only copy the three known inputs. Do not include a remote, operator identity,
// agent state, workflow definitions or the history of the Iris checkout.
export function prepareFixture(destination?: string) {
  if (destination !== undefined) assert.ok(destination.endsWith(".bundle"), "Expected a .bundle path");
  const root = mkdtempSync(join(tmpdir(), "iris-fixture-"));
  try {
    const source = join(root, "source");
    git(root, "init", "-b", "main", source);
    for (const name of files) {
      const path = join(source, name);
      copyFileSync(join(fixture, name), path);
      chmodSync(path, 0o644);
    }
    git(source, "add", "--", ...files);
    git(source, "commit", "-m", "Broken addition");
    const sha = git(source, "rev-parse", "HEAD").trim();
    const bundle = join(root, "add.bundle");
    git(source, "bundle", "create", bundle, "refs/heads/main", "HEAD");
    git(root, "clone", "--quiet", bundle, "restored");
    const restored = join(root, "restored");
    assert.equal(git(restored, "rev-parse", "HEAD").trim(), sha);
    assert.deepEqual(git(restored, "ls-files", "-z").split("\0").filter(Boolean), files);
    const report = verify(restored, "baseline");
    assert.equal(report.sha, sha);
    assert.ok(report.status === "failed" && report.exit === 1 && report.tests === 2 && report.passed === 0
      && report.log.includes("# fail 2"), "The baseline must reproduce both failures");
    if (destination !== undefined) {
      writeFileSync(destination, readFileSync(bundle), { flag: "wx", mode: 0o600 });
    }
    return { sha, tests: report.tests, failed: 2, exported: destination !== undefined };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  assert.ok(process.argv.length <= 3, "usage: node poc/fixture/export.ts [path.bundle]");
  console.log(JSON.stringify(prepareFixture(process.argv[2])));
}
