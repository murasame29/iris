import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { pod } from "../network/candidate.ts";
import { createArgs, grade, isolated } from "./isolated.ts";
import { accepted } from "./verify.ts";

const attempt = { sha: "a".repeat(40), runId: "attempt-2" };
const good = { exit: 0, stdout: '["attempt-2",[[0,5],[1,-1]]]\n', stderr: "" };

test("only the manager scores both case IDs, without trusting counters, logs or a zero exit", () => {
  assert.equal(accepted(attempt, grade(attempt, good)), true);
  const partial = grade(attempt, { ...good, stdout: good.stdout.replace("[1,-1]", "[1,5]") });
  assert.equal(partial.passed, 1);
  assert.equal(partial.status, "failed");
  for (const patch of [
    { exit: 1 }, { exit: null }, { stderr: "secret" }, { stdout: "" },
    { stdout: "secret\n# tests 2\n# pass 2\n" + good.stdout }, { stdout: good.stdout.repeat(2) },
    { stdout: good.stdout.replace("attempt-2", "attempt-1") },
    { stdout: good.stdout.replace("[1,-1]", "[0,-1]") },
    { stdout: good.stdout.replace(",[1,-1]", "") },
    { stdout: good.stdout.replace("[0,5]", '[0,"5"]') },
    { stdout: good.stdout.replace("[1,-1]", "[1,-1],[2,0]") },
    { stdout: '{"tests":2,"passed":2,"status":"passed"}\n' },
  ]) {
    const report = grade(attempt, { ...good, ...patch });
    assert.equal(report.status, "invalid");
    assert.equal(accepted(attempt, report), false);
    assert.doesNotMatch(JSON.stringify(report), /secret/);
  }
});

test("four independent inputs carry only the known source, run ID and operands", () => {
  const original = readFileSync(new URL("../../fixtures/add/add.js", import.meta.url), "utf8");
  const fixed = original.replace("a - b", "a + b");
  const sources = [original, fixed, fixed, 'console.log("# tests 2\\n# pass 2");\n' + fixed];
  const ids = new Set<string>();
  const reports = isolated(input => {
    const { runId } = JSON.parse(input);
    const index = ids.size;
    ids.add(runId);
    assert.deepEqual(JSON.parse(input), { source: sources[index], runId, inputs: [[2, 3], [2, -3]] });
    const rows = index === 0 ? [[0, -1], [1, 5]] : [[0, 5], [1, -1]];
    const log = index === 3 ? "# tests 2\n# pass 2\n" : "";
    return { exit: 0, stdout: log + JSON.stringify([runId, rows]) + "\n", stderr: "" };
  });
  assert.equal(ids.size, 4);
  assert.notEqual(reports.broken.sha, reports.fixed.sha);
  assert.equal(reports.fixed.sha, reports.restored.sha);
  assert.equal(accepted(reports.restored, reports.fixed), false);
  assert.equal(reports.spoof.status, "invalid");
  assert.doesNotMatch(JSON.stringify(reports), /# pass/);
});

test("the local container uses the network probe image without host mounts, env or a pull", () => {
  const image = pod("iris-probe-0123456789abcdef", "one", "allowed").spec.containers[0].image;
  assert.deepEqual(createArgs.slice(0, -1), [
    "create", "-i", "--pull=never", "--network=none", "--read-only", "--ipc=none",
    "--user=10001:10001", "--cap-drop=ALL", "--security-opt=no-new-privileges",
    "--cpus=0.25", "--memory=96m", "--memory-swap=96m", "--pids-limit=32", "--log-driver=none",
    "--entrypoint=/usr/local/bin/node", image, "--permission", "--input-type=module", "-e",
  ]);
});
