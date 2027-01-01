import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixture } from "../identity/github.ts";
import { crewResult } from "./crew-live.ts";

const edit = { candidate: fixture.replace("a - b", "a + b"), startupMs: 10, runMs: 120, credits: [0.2, 0.1] };
const report = { ...edit, stage: "matched", turns: 2, passed: 2, reviewed: true, completed: true, debug: "dummy-secret" };
const failure = "Kiro Crew did not return one verified, reviewed edit. No fallback.";

test("Crew exposes only the exact reviewed edit and validated metrics", () => {
  assert.deepEqual(crewResult(JSON.stringify(report)), edit);
  for (const change of [
    { candidate: fixture }, { candidate: edit.candidate + "// extra" }, { stage: "ready" }, { completed: false },
    { passed: 1 }, { passed: "2" }, { reviewed: false }, { reviewed: 1 }, { turns: 1 }, { turns: 3 },
    { startupMs: -1 }, { runMs: 9 }, { runMs: 1.5 }, { credits: [0] }, { credits: [null, 1] }, { credits: [1, -1] },
  ]) {
    assert.throws(() => crewResult(JSON.stringify({ ...report, ...change })), { message: failure });
  }
  assert.throws(() => crewResult("dummy-secret"), { message: failure });
});

test("crewLive runs the worker with an empty environment and suppresses raw errors", t => {
  const root = mkdtempSync("/tmp/iris-crew-test-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, ".local/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "kirocrew"), "");
  writeFileSync(join(bin, "report"), JSON.stringify(report));
  writeFileSync(join(bin, "python"), `#!/bin/bash
set -eu
[[ "$PWD" == /tmp && $# == 4 && "$1" == -IB && "$2" == */poc/harness/crew-live.py ]]
[[ "$3" == --included-credits && "$4" == */node ]]
[[ ! -v HOME && ! -v GH_TOKEN && ! -v GITHUB_TOKEN && ! -v KIRO_API_KEY && ! -v OPENAI_API_KEY ]]
echo dummy-secret >&2
here=$(/usr/bin/dirname "$0")
/bin/cat "$here/report"
[[ ! -f "$here/fail" ]]
`, { mode: 0o700 });
  const script = `
    import assert from "node:assert/strict";
    import { homedir } from "node:os";
    import { crewLive } from "./crew-live.ts";
    assert.equal(homedir(), process.env.HOME);
    if (process.argv[1] === "success") assert.deepEqual(await crewLive(), ${JSON.stringify(edit)});
    else await assert.rejects(crewLive(), { message: ${JSON.stringify(failure)} });
  `;
  for (const mode of ["success", "failure"]) {
    if (mode === "failure") writeFileSync(join(bin, "fail"), "");
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, mode], {
      cwd: import.meta.dirname, timeout: 5000, encoding: "utf8",
      env: { HOME: root, GH_TOKEN: "dummy", GITHUB_TOKEN: "dummy", KIRO_API_KEY: "dummy", OPENAI_API_KEY: "dummy" },
    });
    assert.equal(child.status, 0);
    assert.equal(child.stdout + child.stderr, "");
  }
});

test("the offline Crew usage gate requires 20 included Free credits and zero overage", () => {
  const check = `
import runpy, sys
eligible = runpy.run_path(sys.argv[1])["eligible"]
free = dict(plan="KIRO FREE", source="api", credits_plan=300, credits_used=280, credits_overage=0, cost_usd=0)
assert eligible(free) and eligible(dict(free, credits_used=0))
for change in (dict(credits_used=280.01), dict(credits_used=301), dict(credits_overage=1), dict(cost_usd=0.01),
               dict(plan="KIRO PRO"), dict(plan="UNKNOWN"), dict(source="cache")):
    assert not eligible(free | change)
for key in free:
    assert not eligible({k: v for k, v in free.items() if k != key})
for key in ("credits_used", "credits_plan", "credits_overage", "cost_usd"):
    for invalid in (None, False, "0", -1, float("nan"), float("inf"), 1_000_001):
        assert not eligible(free | {key: invalid})
`;
  const child = spawnSync("python3", ["-IBS", "-c", check, join(import.meta.dirname, "crew-live.py")], {
    cwd: "/tmp", env: {}, encoding: "utf8", timeout: 5000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "");
});

test("the local Crew verifier rejects modified inputs before writing or starting a process", () => {
  const check = `
import runpy, sys
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
probe = runpy.run_path(sys.argv[1])
original = probe["fixture_source"]().decode()
fixed = original.replace("a - b", "a + b")
with TemporaryDirectory() as scratch:
    root = Path(scratch)
    with patch("subprocess.run", side_effect=RuntimeError("unexpected execution")):
        for source, reply in [(original + " ", fixed), (original, fixed + "// extra"), (original, original)]:
            try:
                probe["verify"](root, source, reply)
            except ValueError:
                continue
            raise RuntimeError("unexpected local verification")
        assert not list(root.iterdir())
    probe["verify"](root, original, fixed.rstrip("\\n"))
    assert probe["state"]["passed"] == 2
`;
  const child = spawnSync("python3", ["-IBS", "-c", check, join(import.meta.dirname, "crew-live.py"), process.execPath], {
    cwd: "/tmp", env: {}, encoding: "utf8", timeout: 15000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "");
});

test("abort terminates a synthetic Crew worker and waits for close without accepting its late answer", t => {
  const root = mkdtempSync("/tmp/iris-crew-abort-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, ".local/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "kirocrew"), "");
  writeFileSync(join(bin, "python"), `#!/bin/bash
set -eu
here=$(/usr/bin/dirname "$0")
trap 'echo stopped > "$here/done"; /bin/cat "$here/report"; exit 0' TERM
echo "$$" > "$here/pid"
while true; do /bin/sleep 0.02; done
`, { mode: 0o700 });
  writeFileSync(join(bin, "report"), JSON.stringify(report));
  const script = `
    import assert from "node:assert/strict";
    import { existsSync, readFileSync } from "node:fs";
    import { setTimeout } from "node:timers/promises";
    import { crewLive } from "./crew-live.ts";
    const bin = process.env.HOME + "/.local/bin/";
    const stop = new AbortController();
    const closed = assert.rejects(crewLive(stop.signal), { message: ${JSON.stringify(failure)} });
    for (let n = 0; n < 100 && !existsSync(bin + "pid"); n++) await setTimeout(10);
    stop.abort();
    await closed;
    assert.ok(existsSync(bin + "done"));
    const pid = Number(readFileSync(bin + "pid", "utf8"));
    assert.ok(!existsSync("/proc/" + pid));
  `;
  const log = join(root, "out");
  const fd = openSync(log, "w");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: import.meta.dirname, env: { HOME: root }, stdio: ["ignore", fd, fd], timeout: 6000,
  });
  closeSync(fd);
  assert.ifError(child.error);
  assert.equal(child.status, 0, readFileSync(log, "utf8"));
  assert.equal(readFileSync(log, "utf8"), "");
});
