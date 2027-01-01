import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { networkGuard, networkPolicy, sandbox, target, type Run } from "./resources.ts";

const deadline = new Date("2030-01-01T00:05:00Z");

test("the live probe needs an explicit disposable kind run and accepts no external cluster", () => {
  for (const args of [[], ["--context", "production"], ["--kind", "--kubeconfig", "/tmp/other"],
    ["--kind", "--gvisor", "--kiro"], ["--gvisor"]]) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("./run.ts", import.meta.url)), ...args], {
      env: { PATH: "" }, encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /usage: node poc\/sandbox\/run.ts --kind/);
  }
});

test("the gVisor installer refuses other nodes before invoking any external command", () => {
  const script = fileURLToPath(new URL("./install-gvisor.sh", import.meta.url));
  for (const name of ["production", "iris-gitea-111111111111", "iris-m0-111111111111-control-plane"]) {
    const result = spawnSync("/bin/bash", [script, name], { env: { PATH: "", KUBECONFIG: script } });
    assert.equal(result.status, 2);
  }
});

test("an unverified archive never reaches the kind node", () => {
  const script = fileURLToPath(new URL("./install-gvisor.sh", import.meta.url));
  const stubs = `
    uname() { echo 'Linux x86_64'; }
    kubectl() { echo 'https://127.0.0.1:6443'; }
    docker() {
      case "$1" in
        port) echo '127.0.0.1:6443' ;;
        inspect) echo 'iris-m0-111111111111' ;;
        *) echo "unexpected docker $1" >&2; exit 3 ;;
      esac
    }
    curl() { echo 'empty download' >&2; }
    source "$KUBECONFIG" iris-m0-111111111111
  `;
  const result = spawnSync("/bin/bash", ["-c", stubs], {
    env: { PATH: "/usr/bin:/bin", KUBECONFIG: script }, encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), "empty download");
});

test("gVisor workloads require the guest kernel and only loopback before doing any work", () => {
  for (const run of ["run-a", "run-b"] as const) {
    const { spec } = sandbox(run, deadline, true).spec.podTemplate;
    assert.equal(spec.runtimeClassName, "iris-gvisor");
    assert.equal(spec.automountServiceAccountToken, false);
    assert.equal(spec.securityContext.runAsUser, 10001);
    const guard = networkGuard("iris-gvisor");
    assert.ok(spec.containers[0].command[2].startsWith(guard));
    assert.ok(spec.containers[0].readinessProbe.exec?.command[2].startsWith(guard));
    const check = (kernel: string, devices: string) => spawnSync("/bin/sh", ["-ec",
      'uname() { echo "$KERNEL"; }; awk() { echo "$DEVICES"; }; ' + guard],
      { env: { PATH: "/usr/bin:/bin", KERNEL: kernel, DEVICES: devices } }).status;
    assert.equal(check("4.19.0-gvisor", "lo:"), 0);
    assert.equal(check("ordinary node", "lo:"), 1);
    assert.equal(check("4.19.0-gvisor", "eth0:\nlo:"), 1);
  }
});

test("the fixed harness can only request the two known Runs", () => {
  for (const value of ["other", "run-a; echo", { secret: "test" }]) {
    assert.throws(() => sandbox(value as Run, deadline));
  }
  const a = sandbox("run-a", deadline);
  const b = sandbox("run-b", deadline);
  assert.equal(a.apiVersion, "agents.x-k8s.io/v1beta1");
  assert.equal(a.spec.shutdownPolicy, "Delete");
  assert.equal(a.spec.shutdownTime, deadline.toISOString());
  assert.notEqual(a.spec.podTemplate.spec.containers[0].command.at(-1), b.spec.podTemplate.spec.containers[0].command.at(-1));
});

test("all fixtures use one bounded emptyDir and a restricted non-root process", () => {
  for (const { spec } of [sandbox("run-a", deadline).spec.podTemplate, target("allowed"), target("blocked")]) {
    assert.equal(spec.automountServiceAccountToken, false);
    assert.equal(spec.restartPolicy, "Never");
    assert.deepEqual(spec.volumes, [{ name: "work", emptyDir: { sizeLimit: "8Mi" } }]);
    assert.equal(spec.securityContext.runAsNonRoot, true);
    assert.ok(spec.securityContext.runAsUser > 0);
    assert.equal(spec.securityContext.seccompProfile.type, "RuntimeDefault");
    assert.equal(spec.containers.length, 1);
    const container = spec.containers[0];
    assert.match(container.image, /@sha256:[0-9a-f]{64}$/);
    assert.deepEqual(container.volumeMounts, [{ name: "work", mountPath: "/work" }]);
    assert.deepEqual(container.securityContext, {
      allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] },
    });
    assert.doesNotMatch(JSON.stringify(spec), /"secret|"hostPath"|"envFrom"|"privileged"/);
  }
});

test("Runs require their CNI profile and an exact loopback response, controls keep HTTP readiness", () => {
  for (const name of ["allowed", "blocked"] as const) {
    const control = target(name).spec.containers[0];
    assert.deepEqual(control.readinessProbe.httpGet, { port: 8080, path: "/" });
    assert.doesNotMatch(control.command[2], /ifalias/);
  }
  for (const run of ["run-a", "run-b"] as const) {
    const container = sandbox(run, deadline).spec.podTemplate.spec.containers[0];
    assert.ok(container.command[2].startsWith(networkGuard("iris-test")));
    const probe = container.readinessProbe.exec;
    assert.ok(probe);
    const [shell, flags, script, ...args] = probe.command;
    // Exercise the actual readiness shell with fixed inputs and no network access.
    const stubs = `
      cat() { test "$1" = /sys/class/net/eth0/ifalias && echo "$ALIAS"; }
      wget() { case "$*" in *http://127.0.0.1:8080/) echo "$BODY" ;; *) return 1 ;; esac; }
    `;
    const ready = (alias: string, body: string) => spawnSync("/bin/" + shell, [flags, stubs + script, ...args],
      { env: { PATH: "", ALIAS: alias, BODY: body } }).status === 0;
    assert.ok(ready("iris-test", run));
    assert.ok(!ready("", run));
    assert.ok(!ready("iris-editor", run));
    assert.ok(!ready("iris-test", run === "run-a" ? "run-b" : "run-a"));
  }
});

test("both run labels are selected and the single outbound rule excludes other Runs", () => {
  const { podSelector, policyTypes, ingress, egress } = networkPolicy.spec;
  assert.deepEqual(policyTypes, ["Ingress", "Egress"]);
  assert.deepEqual(ingress, []);
  assert.deepEqual(egress, [{
    to: [{ podSelector: { matchLabels: target("allowed").metadata.labels } }],
    ports: [{ protocol: "TCP", port: 8080 }],
  }]);
  for (const run of ["run-a", "run-b"] as const) {
    const { labels } = sandbox(run, deadline).spec.podTemplate.metadata;
    assert.equal(labels.role, podSelector.matchLabels.role);
    assert.notEqual(labels.role, target("allowed").metadata.labels.role);
    assert.equal(labels.run, run);
  }
});
