import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fixture } from "../identity/github.ts";
import { runWithSource } from "./crew-local.ts";

test("the Crew pipe rejects alternate source before resolving Python or opening a worker", async () => {
  for (const input of [fixture, fixture.replace("a - b", "a + b") + "// extra", null, { text: "dummy-secret" }]) {
    await assert.rejects(runWithSource(input), /Unexpected local model edit/);
  }
});

test("the Crew local route requires a single explicit flag", () => {
  for (const flags of [[], ["--local", "extra"], ["--github"]]) {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "crew-local.ts"), ...flags], {
      env: { HOME: "/nonexistent" }, stdio: "ignore", timeout: 5000,
    });
    assert.equal(result.status, 2);
  }
});

test("an E2E import sends just the exact source to an isolated worker and requires its success", t => {
  const root = mkdtempSync(join(tmpdir(), "iris-crew-pipe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, ".local/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "kirocrew"), "");
  writeFileSync(join(bin, "python"), `#!/bin/bash
set -eu
[[ $# == 5 && "$1" == -I && "$2" == -B && "$3" == */poc/harness/crew-exec.py ]]
[[ "$4" == */node && "$5" == --source-stdin && ! -v IRIS_TOKEN_A && ! -v HOME ]]
/usr/bin/cmp -s - "$(/usr/bin/dirname "$0")/expected"
`, { mode: 0o700 });
  const answer = fixture.replace("a - b", "a + b");
  const script = `import { runWithSource } from "../harness/crew-local.ts";
    const answer = ${JSON.stringify(answer)};
    if (await runWithSource(answer) !== answer) process.exitCode = 2;`;
  for (const ok of [true, false]) {
    writeFileSync(join(bin, "expected"), ok ? answer : "reject");
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: join(import.meta.dirname, "../e2e"), env: { HOME: root, IRIS_TOKEN_A: "dummy-secret" },
      stdio: "ignore", timeout: 5000,
    });
    assert.equal(result.status, ok ? 0 : 1);
  }
});
