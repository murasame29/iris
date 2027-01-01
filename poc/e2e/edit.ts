import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, writeSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { join } from "node:path";
import { controllerManifest, installController } from "../sandbox/install.ts";
import { namespace, networkGuard, networkPolicy, sandbox } from "../sandbox/resources.ts";
import { fixture } from "../identity/github.ts";

const guard = networkGuard("iris-editor");

// Only the fixed input, test failure count and edit request enter the Pod.
// The orchestrator retains the temporary kubeconfig and internal Git credentials.
export function editSandbox(deadline: Date) {
  const spec = sandbox("run-a", deadline);
  const pod = spec.spec.podTemplate.spec;
  const container = pod.containers[0];
  // Reuse the restricted template without its test HTTP server.
  return {
    ...spec,
    spec: { ...spec.spec, podTemplate: { ...spec.spec.podTemplate, spec: {
      ...pod, containers: [{
        ...container, command: ["sh", "-ec", `${guard}\nmkdir /work/home\nexec sleep 300`],
        readinessProbe: { exec: { command: ["sh", "-ec", `${guard}\ntest -d /work/home`] }, periodSeconds: 1 },
      }],
    } } },
  };
}

export async function edit(cluster: string, mode: string) {
  assert.match(cluster, /^iris-gitea-[a-f0-9]{12}$/);
  assert.ok(["fix", "fail-1", "fail-2", "cancel"].includes(mode));
  const config = join(process.env.HOME!, "kubeconfig");
  assert.equal(process.env.KUBECONFIG, config);
  const kubectl = (args: string[], input?: string) => execFileSync("kubectl",
    ["--kubeconfig", config, "--context", "kind-" + cluster, ...args],
    { encoding: "utf8", input, stdio: ["pipe", "pipe", "inherit"], timeout: 180_000 });
  const k = (...args: string[]) => kubectl(["-n", namespace, ...args]).trim();
  assert.match(kubectl(["config", "view", "--minify", "-o", "jsonpath={.clusters[0].cluster.server}"]),
    /^https:\/\/127\.0\.0\.1:\d+$/);
  if (mode !== "fail-2") {
    installController(kubectl, controllerManifest());
    kubectl(["create", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "Namespace",
      metadata: { name: namespace, labels: { "pod-security.kubernetes.io/enforce": "restricted" } } }));
    kubectl(["create", "-f", "-"], JSON.stringify({ ...networkPolicy, spec: { ...networkPolicy.spec, egress: [] } }));
  }

  const source = readFileSync("add.js", "utf8");
  assert.equal(source, mode === "fail-2" ? fixture + "// fail-1\n" : fixture);
  const log = readFileSync(join(process.env.HOME!, "log"), "utf8");
  assert.match(log, /Z # fail 2$/m);
  kubectl(["create", "-f", "-"], JSON.stringify(editSandbox(new Date(Date.now() + 180_000))));
  try {
    k("wait", "--for=condition=Ready", "sandbox/run-a", "--timeout=120s");
    const pod = k("get", "pods", "-l", "run=run-a", "-o", "name");
    assert.match(pod, /^pod\/[a-z0-9-]+$/);
    // Check actual egress independently of the CNI marker before sending source.
    const control = kubectl(["-n", "default", "get", "pod", "iris-blocked", "-o", "jsonpath={.status.podIP}"]);
    assert.match(control, /^10\.244\.\d+\.\d+$/);
    for (let i = 0; i < 2; i++) {
      const result = k("exec", pod, "--", "sh", "-ec",
        guard + '\nif wget -T 2 -O - "$1" 2>&1; then exit 1; fi', "egress", "http://" + control + ":3000/");
      assert.match(result, /timed out/i);
    }
    kubectl(["-n", "default", "wait", "--for=condition=Ready", "pod/iris-blocked", "--timeout=5s"]);
    console.log("Agent Sandbox ready", pod, mode);
    let replacement = "";
    const channel = createInterface({ input: process.stdin });
    try {
      writeSync(3, "sandbox-ready\n");
      const decision = await channel.question("", { signal: AbortSignal.timeout(90_000) });
      if (mode === "cancel") {
        assert.equal(decision, "cancel");
        return;
      }
      if (decision.startsWith("kiro ")) {
        replacement = decision.slice(5);
        assert.ok(mode === "fix" && replacement === Buffer.from(fixture.replace("a - b", "a + b")).toString("base64"),
          "Unexpected model candidate");
      } else {
        assert.ok(decision === "proceed", "Edit authorization unavailable");
      }
    } finally {
      channel.close();
    }
    const candidate = kubectl(["-n", namespace, "exec", "-i", pod, "--", "sh", "-ec", `${guard}
      test "$(id -u)" = 10001
      test ! -e /var/run/secrets/kubernetes.io/serviceaccount/token
      test ! -e /var/run/docker.sock
      test ! -e /work/add.js
      read -r failure
      test "$failure" = "# fail 2"
      read -r replacement
      cat > /work/add.js
      if [ -n "$replacement" ]; then
        printf '%s' "$replacement" | base64 -d > /work/proposed.js
        mv /work/proposed.js /work/add.js
      elif [ "$1" = fix ]; then
        sed -i 's/return a - b;/return a + b;/' /work/add.js
      else
        echo "// $1" >> /work/add.js
      fi
      cat /work/add.js
    `, "fixture", mode], "# fail 2\n" + replacement + "\n" + source);
    const expected = mode === "fix" ? source.replace("a - b", "a + b") : source + "// " + mode + "\n";
    assert.ok(candidate === expected, "Unexpected Sandbox edit");
    if (replacement) console.log("Applied verified Kiro edit inside Agent Sandbox");
    writeFileSync("add.js", candidate);
  } finally {
    k("delete", "sandbox/run-a", "--cascade=foreground", "--wait", "--timeout=60s");
    assert.equal(k("get", "pods,sandboxes,pvc", "-o", "name"), "");
    console.log("Agent Sandbox reclaimed");
  }
}

if (import.meta.main) await edit(process.argv[2], process.argv[3]);
