import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync, writeSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { join } from "node:path";
import { deleteSandbox, ownedPod } from "../sandbox/ownership.ts";
import { controllerManifest, installController } from "../sandbox/install.ts";
import { checkCodex } from "../harness/codex-local.ts";
import { dispatchFixture } from "../harness/fixture-driver.ts";
import { editSandbox, kiroImage, kiroSandbox, namespace, networkGuard, networkPolicy } from "../sandbox/resources.ts";
import { fixture } from "../identity/github.ts";

const guard = networkGuard("iris-editor");

export async function edit(cluster: string, mode: string) {
  assert.match(cluster, /^iris-gitea-[a-f0-9]{12}$/);
  assert.ok(["fix", "codex-local", "fail-1", "fail-2", "cancel"].includes(mode));
  const codex = mode === "codex-local";
  const acp = process.env.IRIS_LOCAL_ACP;
  assert.ok(codex ? acp?.startsWith("/") : !acp);
  const config = join(process.env.HOME!, "kubeconfig");
  assert.equal(process.env.KUBECONFIG, config);
  const kubectl = (args: string[], input?: string, captureError = false) => execFileSync("kubectl",
    ["--kubeconfig", config, "--context", "kind-" + cluster, ...args],
    { encoding: "utf8", input, stdio: ["pipe", "pipe", captureError ? "pipe" : "inherit"], timeout: 180_000 });
  const k = (...args: string[]) => kubectl(["-n", namespace, ...args]).trim();
  assert.match(kubectl(["config", "view", "--minify", "-o", "jsonpath={.clusters[0].cluster.server}"]),
    /^https:\/\/127\.0\.0\.1:\d+$/);
  if (mode !== "fail-2") {
    installController(kubectl, controllerManifest(), codex ? "kiro" : "editor");
    kubectl(["create", "-f", "-"], JSON.stringify({ ...networkPolicy, spec: { ...networkPolicy.spec, egress: [] } }));
  }

  const source = readFileSync("add.js", "utf8");
  assert.ok(source === (mode === "fail-2" ? fixture + "// fail-1\n" : fixture), "Unexpected fixture");
  const log = readFileSync(join(process.env.HOME!, "log"), "utf8");
  assert.ok(/Z # fail 2$/m.test(log), "Expected two failing fixture tests");
  const revision = () => execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  const sha = revision();
  assert.match(sha, /^[a-f0-9]{40}$/);
  const shutdown = Date.now() + (codex ? 600_000 : 180_000);
  const uid = kubectl(["create", "-f", "-", "-o", "jsonpath={.metadata.uid}"], JSON.stringify(codex
    ? kiroSandbox(new Date(shutdown)) : editSandbox(new Date(shutdown)))).trim();
  try {
    k("wait", "--for=condition=Ready", "sandbox/run-a", "--timeout=120s");
    const currentPod = (previous?: string) => ownedPod("run-a", uid, k("get", "pods", "-l", "run=run-a", "-o", "json"), previous);
    const first = currentPod();
    const pod = "pod/" + first.metadata.name;
    // Check actual egress independently of the CNI marker before sending source.
    const control = kubectl(["-n", "default", "get", "pod", "iris-blocked", "-o", "jsonpath={.status.podIP}"]);
    assert.match(control, /^10\.244\.\d+\.\d+$/);
    if (!codex) for (let i = 0; i < 2; i++) {
      const result = k("exec", pod, "--", "sh", "-ec",
        guard + '\nif wget -T 2 -O - "$1" 2>&1; then exit 1; fi', "egress", "http://" + control + ":3000/");
      assert.match(result, /timed out/i);
    }
    kubectl(["-n", "default", "wait", "--for=condition=Ready", "pod/iris-blocked", "--timeout=5s"]);
    console.log("Agent Sandbox ready", pod, mode);
    // Leave room for the response, the final Pod check and UID-bound cleanup.
    const deadline = Math.min(shutdown - 10_000, Date.now() + (codex ? 300_000 : 110_000));
    assert.ok(deadline > Date.now());
    let replacement = "";
    const channel = createInterface({ input: process.stdin });
    try {
      writeSync(3, `sandbox-ready ${uid} ${sha} ${deadline}\n`);
      const decision = await channel.question("", { signal: AbortSignal.timeout(120_000) });
      if (mode === "cancel") {
        assert.equal(decision, "cancel");
        return;
      }
      if (decision.startsWith("model ")) {
        replacement = decision.slice(6);
        assert.ok(mode === "fix" && replacement === Buffer.from(fixture.replace("a - b", "a + b")).toString("base64"),
          "Unexpected model candidate");
      } else {
        assert.ok(decision === "proceed", "Edit authorization unavailable");
      }
    } finally {
      channel.close();
    }
    // The operator may have spent time approving the edit. Recheck before sending input.
    assert.ok(revision() === sha && Date.now() < deadline);
    const info = currentPod(first.metadata.uid);
    assert.equal(info.metadata.name, first.metadata.name);
    if (codex) {
      assert.ok(acp);
      assert.equal(info.spec.containers[0].image, kiroImage);
      const execArgs = ["--kubeconfig", config, "--context", "kind-" + cluster, "-n", namespace, "exec"];
      const current = async () => revision() === sha && currentPod(first.metadata.uid).metadata.name === first.metadata.name;
      const candidate = await dispatchFixture({
        harness: "codex-acp", billing: "offline",
        async run({ signal }) {
          return checkCodex((args, input) => {
            signal.throwIfAborted();
            assert.ok(Date.now() < deadline);
            return execFileSync("kubectl", [...execArgs, ...(input === undefined ? [] : ["-i"]), pod, "--", ...args], {
              timeout: Math.max(1, Math.min(120_000, deadline - Date.now())), maxBuffer: 256 * 1024, encoding: "utf8",
              stdio: [typeof input === "number" ? input : "pipe", "pipe", "pipe"],
              input: typeof input === "string" ? input : undefined,
            });
          }, control, args => spawn("kubectl", [...execArgs, "-i", pod, "--", ...args], { stdio: "pipe" }),
          { acp, signal, deadline });
        },
      }, { sandboxUid: uid, sha, deadline }, current, AbortSignal.timeout(Math.max(1, deadline - Date.now())));
      assert.ok(candidate === source.replace("a - b", "a + b"));
      writeFileSync("add.js", candidate);
      return;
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
    if (replacement) console.log("Applied verified model edit inside Agent Sandbox");
    writeFileSync("add.js", candidate);
  } finally {
    deleteSandbox(kubectl, "run-a", uid);
    assert.equal(k("get", "pods,sandboxes,pvc", "-o", "name"), "");
    console.log("Agent Sandbox reclaimed");
  }
}

if (import.meta.main) await edit(process.argv[2], process.argv[3]);
