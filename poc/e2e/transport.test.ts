import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fixture } from "../identity/github.ts";
import { expectedPatch } from "./run.ts";

// Exercise the real --github entry point with no network, Docker or external CLI.
// Only the child process's fetch and the bash executable are replaced.
const mockApi = `
let reads = 0;
globalThis.fetch = async (url, options) => {
  if (options.method !== "GET") throw Error();
  const token = options.headers.Authorization;
  const a = token === "Bearer ghu_dummy_a";
  if (!a && token !== "Bearer ghu_dummy_b") throw Error();
  if (url === "https://api.github.com/user") return Response.json({ id: a ? 1 : 2 });
  if (url === "https://api.github.com/user/installations?per_page=100") {
    const installations = a ? [{ app_id: 5, id: 4, account: { login: "iris", type: "Organization" },
      repository_selection: "selected", permissions: { contents: "read", metadata: "read" }, suspended_at: null }] : [];
    return Response.json({ total_count: installations.length, installations });
  }
  const repo = "https://api.github.com/repos/iris/fixture";
  if (url === repo) {
    if (!a) return new Response("", { status: 404 });
    return Response.json({ private: true, full_name: "iris/fixture", permissions: { pull: true, push: false } });
  }
  if (url !== repo + "/contents/add.js?ref=" + process.env.IRIS_TEST_SHA || !a) throw Error();
  if (++reads === Number(process.env.REVOKE_AT)) return new Response("", { status: 404 });
  return new Response(${JSON.stringify(fixture)});
};
`;

test("the GitHub probe keeps both tokens out of the worker and checks access again after restore", t => {
  const dir = mkdtempSync(join(tmpdir(), "iris-transport-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const api = join(dir, "mock.mjs");
  writeFileSync(api, mockApi);
  const base = "1".repeat(40), sha = "2".repeat(40);
  const summary = (id: string, revision: string, passed: number) => JSON.stringify({
    sha: revision, runId: id, jobId: id, conclusion: passed ? "success" : "failure", tests: 2, passed,
  });
  writeFileSync(join(dir, "bash"), `#!/bin/bash
set -eu
[[ "$2" == --controlled && -d "$HOME" && "$HOME" != "$PATH" ]]
[[ ! -v IRIS_TOKEN_A && ! -v IRIS_TOKEN_B && ! -v IRIS_TEST_REPO && ! -v GITHUB_TOKEN && ! -v KUBECONFIG ]]
expect() { read -r -t 3 line && [[ "$line" == "$1" ]]; }
expect '${Buffer.from(fixture).toString("base64")}'
echo before-push >&3
expect push
echo '${summary("1", base, 0)}' >&3
expect fix
echo sandbox-ready >&3
expect proceed
echo edit-complete >&3
expect publish
echo before-push >&3
expect push
echo '${summary("2", sha, 2)}' >&3
expect restore
printf '%s\\n' '${JSON.stringify({ sha, patch: expectedPatch })}' >&3
`, { mode: 0o700 });
  for (const revoke of [false, true]) {
    // Capture both streams in files to avoid socket-backed stdio loss under WSL.
    const out = join(dir, "out"), err = join(dir, "err");
    const stdoutFd = openSync(out, "w"), stderrFd = openSync(err, "w");
    const { status, error } = spawnSync(process.execPath, [
      "--import", api, join(import.meta.dirname, "run.ts"), "--kind", "success", "--github",
    ], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", stdoutFd, stderrFd], env: {
      HOME: dir, PATH: dir, TMPDIR: dir, IRIS_TEST_REPO: "iris/fixture", IRIS_TEST_SHA: "a".repeat(40),
      IRIS_ID_A: "1", IRIS_ID_B: "2", IRIS_TOKEN_A: "ghu_dummy_a", IRIS_TOKEN_B: "ghu_dummy_b",
      GITHUB_TOKEN: "dummy-secret", KUBECONFIG: "dummy-secret", REVOKE_AT: revoke ? "8" : "0",
    } });
    closeSync(stdoutFd);
    closeSync(stderrFd);
    const stdout = readFileSync(out, "utf8"), stderr = readFileSync(err, "utf8");
    assert.ifError(error);
    assert.doesNotMatch(stdout + stderr, /dummy-secret|ghu_dummy/);
    assert.deepEqual(readdirSync(dir).sort(), ["bash", "err", "mock.mjs", "out"]);
    if (revoke) {
      assert.equal(status, 1);
      assert.match(stderr, /Artifact access denied/);
      assert.doesNotMatch(stdout + stderr, /diff --git|return a|"artifact"/);
    } else {
      assert.equal(status, 0, stderr);
      const { artifact } = JSON.parse(stdout.trim().split("\n").at(-1)!);
      assert.equal(artifact.sha, sha);
      assert.equal(artifact.patch, expectedPatch);
    }
  }
});
