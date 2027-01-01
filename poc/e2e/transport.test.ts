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
    const installations = a ? [{ app_id: 5, id: 4, account: { id: 6, login: "iris", type: "Organization" },
      repository_selection: "selected", permissions: { contents: "read", metadata: "read" }, suspended_at: null }] : [];
    return Response.json({ total_count: installations.length, installations });
  }
  const repo = "https://api.github.com/repos/iris/fixture";
  if (url === repo) {
    if (!a) return new Response("", { status: 404 });
    return Response.json({ id: 7, owner: { id: 6 }, private: true, full_name: "iris/fixture", permissions: { pull: true, push: false } });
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

test("the gh owner path isolates CLI credentials and checks access again just before push", t => {
  const dir = mkdtempSync(join(tmpdir(), "iris-owner-transport-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const user = { id: 1, login: "owner", type: "User" };
  const org = { id: 2, login: "iris", type: "Organization" };
  const repo = { id: 3, full_name: "iris/fixture", owner: org, private: true, visibility: "private",
    permissions: { admin: true } };
  const item = { type: "file", name: "add.js", path: "add.js", sha: "29b385181d203ecb3e293909118bd66d5321dad4",
    size: Buffer.byteLength(fixture), encoding: "base64", content: Buffer.from(fixture).toString("base64") };
  writeFileSync(join(dir, "gh"), `#!/bin/bash
set -eu
[[ "$GH_TOKEN" = dummy-secret && "$1" = api && "$5" = GET ]]
shift 9
case "$1" in
  /user) echo '${JSON.stringify(user)}' ;;
  /user/memberships/orgs/iris) echo '${JSON.stringify({ state: "active", role: "admin", user, organization: org })}' ;;
  /repos/iris/fixture)
    if [[ -f "$PATH/denied" ]]; then echo 'dummy-secret' >&2; exit 1; fi
    echo '${JSON.stringify(repo)}' ;;
  /repos/iris/fixture/contents/add.js?ref=*) echo '${JSON.stringify(item)}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const job = { sha: "1".repeat(40), runId: "1", jobId: "1", conclusion: "failure", tests: 2, passed: 0 };
  writeFileSync(join(dir, "bash"), `#!/bin/bash
set -eu
[[ "$2" == --controlled && "$HOME" != "$PATH" ]]
[[ ! -v GH_TOKEN && ! -v GH_CONFIG_DIR && ! -v GITHUB_TOKEN && ! -v KUBECONFIG && ! -v IRIS_TOKEN_A ]]
expect() { read -r -t 4 line && [[ "$line" == "$1" ]]; }
expect '${Buffer.from(fixture).toString("base64")}'
echo before-push >&3
expect push
echo '${JSON.stringify(job)}' >&3
expect fix
echo sandbox-ready >&3
expect proceed
echo edit-complete >&3
expect publish
: > "$PATH/denied"
echo before-push >&3
expect stop
: > "$PATH/confirmed"
`, { mode: 0o700 });
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "../identity/cli.ts"), "--kind", "iris/fixture"], {
    env: { HOME: dir, PATH: dir, TMPDIR: dir, GH_TOKEN: "dummy-secret", GH_CONFIG_DIR: "dummy-secret",
      GITHUB_TOKEN: "dummy-secret", KUBECONFIG: "dummy-secret", IRIS_TOKEN_A: "ghu_dummy" },
    encoding: "utf8", timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /dummy-secret|ghu_dummy|diff --git|cliOwnerCheck/);
  assert.deepEqual(readdirSync(dir).sort(), ["bash", "confirmed", "denied", "gh"]);
});
