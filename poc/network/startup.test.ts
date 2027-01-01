import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startupProbe } from "./startup.ts";

const allowed = "10.244.0.5", blocked = "10.244.0.6";
const config = { irisAddress: allowed, irisMode: "test", prevResult: { cniVersion: "0.3.1", ips: [] } };

test("the installer rejects other clusters, unsupported profiles and malformed addresses", () => {
  for (const args of [
    ["iris-m0-000000000000", "ci-harness", allowed], ["existing", "test", allowed], ["iris-gitea-000000000000", "kiro", allowed], ["iris-m0-000000000000", "ci", allowed],
    ["iris-gitea-000000000000", "test", allowed], ["iris-gitea-000000000000", "ci", "127.0.0.1"],
    ["iris-m0-000000000000", "test", "10.244.0.255"], ["iris-m0-000000000000", "test", allowed + ";"],
  ]) {
    assert.equal(spawnSync("/bin/bash", [join(import.meta.dirname, "install.sh"), ...args],
      { env: { PATH: "/nonexistent" } }).status, 2);
  }
});

test("ADD requires valid metadata and a private network namespace, DEL is idempotent", t => {
  const dir = mkdtempSync(join(tmpdir(), "iris-cni-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, "config");
  function invoke(name: string, overrides = {}, command = "ADD", namespace = "iris-m0") {
    writeFileSync(input, JSON.stringify({ ...config, ...overrides }));
    const fd = openSync(input, "r");
    try {
      return spawnSync("/bin/bash", [join(import.meta.dirname, "iris-guard")], {
        env: { CNI_COMMAND: command, CNI_IFNAME: "eth0", CNI_NETNS: "/proc/self/ns/net",
          CNI_ARGS: "K8S_POD_NAMESPACE=" + namespace + ";K8S_POD_NAME=" + name },
        stdio: [fd, "pipe", "pipe"], encoding: "utf8", timeout: 3000,
      });
    } finally {
      closeSync(fd);
    }
  }
  assert.deepEqual(JSON.parse(invoke("allowed").stdout), config.prevResult);
  for (const result of [invoke("run-a"), invoke("run-a", { irisMode: "ci" }), invoke("run-a", { irisMode: "ci-harness" }), invoke("run-a", { irisMode: "kiro" }),
    invoke("iris-runner-x", { irisMode: "ci-harness" }, "ADD", "default"),
    invoke("iris-runner-x", { irisMode: "ci" }, "ADD", "default"),
    invoke(""), invoke("allowed;K8S_POD_NAME=other"), invoke("allowed", { prevResult: null }),
    invoke("allowed", { irisAddress: allowed + " accept" }), invoke("allowed", { irisMode: "other" })]) {
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).code, 100);
  }
  assert.equal(invoke("run-a", {}, "DEL").status, 0);
});

test("the first request must time out before the positive control succeeds", () => {
  const pod = startupProbe(0, allowed, blocked);
  assert.equal(pod.spec.restartPolicy, "Never");
  assert.equal(pod.spec.automountServiceAccountToken, false);
  assert.ok(!("labels" in pod.metadata));
  assert.throws(() => startupProbe(0, allowed, allowed));
  assert.throws(() => startupProbe(0, "127.0.0.1", blocked));
  const [, , script, ...args] = pod.spec.containers[0].command;
  const mock = `
cat() { echo "$MARKER"; }
wget() {
  case "$4" in
    http://10.244.0.6:8080/) echo "$RESULT"; return "$CODE" ;;
    http://10.244.0.5:8080/) echo "$POSITIVE" ;;
    *) exit 2 ;;
  esac
}
`;
  function run(overrides: NodeJS.ProcessEnv) {
    return spawnSync("/bin/sh", ["-ec", mock + script, ...args], {
      env: { PATH: "/nonexistent", MARKER: "iris-test", CODE: "1", RESULT: "timed out",
        POSITIVE: "allowed", ...overrides },
    }).status;
  }
  assert.equal(run({}), 0);
  for (const bad of [{ MARKER: "" }, { CODE: "0" }, { RESULT: "connection refused" }, { POSITIVE: "other" }]) {
    assert.notEqual(run(bad), 0);
  }
});
