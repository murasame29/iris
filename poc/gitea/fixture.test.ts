import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { git } from "../ci/local.ts";

const here = import.meta.dirname;
const script = readFileSync(join(here, "run.sh"), "utf8");
const original = readFileSync(join(here, "../../fixtures/add/add.js"), "utf8");

for (const mode of ["standalone", "--controlled"]) {
  test("Gitea " + mode + " only receives exact synthetic trees", t => {
    const dir = mkdtempSync("/tmp/iris-runner-input-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    git(dir, "init", "-q", "-b", "main");
    mkdirSync(join(dir, ".gitea/workflows"), { recursive: true });
    for (const name of ["package.json", "add.test.js"]) copyFileSync(join(here, "../../fixtures/add", name), join(dir, name));
    let workflow = readFileSync(join(here, "check.yaml"), "utf8");
    if (mode === "standalone") {
      workflow += script.split("<<'STEP'\n")[1].split("\nSTEP\n")[0] + "\n";
      copyFileSync(join(here, "upload.ts"), join(dir, ".gitea/upload.ts"));
    }
    const path = join(dir, ".gitea/workflows/test.yml");
    const source = join(dir, "add.js");
    writeFileSync(path, workflow);
    const check = (allowed: boolean) => {
      git(dir, "add", ".");
      git(dir, "commit", "--allow-empty", "-qm", "sample");
      const sha = git(dir, "rev-parse", "HEAD").trim();
      const result = spawnSync("bash", [join(here, "fixture.sh"), mode, sha], {
        cwd: dir, env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 5000,
      });
      assert.equal(result.status, allowed ? 0 : 1, result.stderr);
    };
    writeFileSync(source, original);
    check(true);
    for (const extra of ["// fail-1\n", "// fail-1\n// fail-2\n"]) {
      writeFileSync(source, original + extra);
      check(mode === "--controlled");
    }
    writeFileSync(source, original + "// unrecognized\n");
    check(false);
    writeFileSync(source, original.replace("a - b", "a + b"));
    check(true);
    chmodSync(source, 0o755);
    check(false);
    chmodSync(source, 0o644);
    writeFileSync(join(dir, "README.md"), "No source changes.\n");
    check(mode === "standalone");
    rmSync(join(dir, "README.md"));
    writeFileSync(path, workflow + "# changed\n");
    check(false);
    writeFileSync(path, workflow);
    writeFileSync(join(dir, "add.test.js"), "// changed\n");
    check(false);
  });
}
