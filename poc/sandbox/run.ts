import { controllerManifest, installController } from "./install.ts";
import { deleteSandbox, ownedPod } from "./ownership.ts";
import { checkCodex } from "../harness/codex-local.ts";
import { checkKiroPod } from "../harness/kiro-pod.ts";
import { startupProbe } from "../network/startup.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kiroImage, kiroSandbox, namespace, networkPolicy, nodeImage, release, sandbox, target, type Run } from "./resources.ts";

const kiro = process.argv[3] === "--kiro";
const codex = process.argv[3] === "--codex-local";
const cancelCodex = codex && process.argv[4] === "--cancel";
const gvisor = process.argv[3] === "--gvisor";
const useCredits = kiro && process.argv[4] === "--kiro-included-credits";
const cancel = useCredits && process.argv[5] === "--cancel-after-read";
const flags = kiro ? ["--kind", "--kiro"] : ["--kind"];
if (gvisor) flags.push("--gvisor");
if (codex) flags.push("--codex-local");
if (cancelCodex) flags.push("--cancel");
if (useCredits) flags.push("--kiro-included-credits");
if (cancel) flags.push("--cancel-after-read");
assert.deepEqual(process.argv.slice(2), flags,
  "usage: node poc/sandbox/run.ts --kind [--gvisor | --codex-local [--cancel] | --kiro [--kiro-included-credits [--cancel-after-read]]]");
const cluster = "iris-m0-" + randomBytes(6).toString("hex");
const dir = mkdtempSync(join(tmpdir(), "iris-kind-"));
const kubeconfig = join(dir, "config");
const env = { ...process.env, KUBECONFIG: kubeconfig, KIND_EXPERIMENTAL_PROVIDER: "docker",
  DOCKER_HOST: "unix:///var/run/docker.sock", DOCKER_CONTEXT: "" };

function exec(cmd: string, args: string[], input?: string, captureError = false) {
  return execFileSync(cmd, args, { env, input, encoding: "utf8", timeout: 300_000, stdio: ["pipe", "pipe", captureError ? "pipe" : "inherit"] });
}

function kubectl(args: string[], input?: string, captureError = false) {
  return exec("kubectl", ["--kubeconfig", kubeconfig, "--context", "kind-" + cluster, ...args], input, captureError).trim();
}

const k = (...args: string[]) => kubectl(["-n", namespace, ...args]);
const create = (obj: object) => kubectl(["create", "-f", "-"], JSON.stringify(obj));
const createSandbox = (obj: object) => kubectl(["create", "-f", "-", "-o", "jsonpath={.metadata.uid}"], JSON.stringify(obj));
const inside = (pod: string, ...cmd: string[]) => k("exec", pod, "--", ...cmd);

function ready(run: Run, sandboxUid: string, started: number) {
  k("wait", "--for=condition=Ready", "sandbox/" + run, "--timeout=120s");
  const { metadata, spec, status } = ownedPod(run, sandboxUid, k("get", "pods", "-l", "run=" + run, "-o", "json"));
  assert.equal(spec.automountServiceAccountToken, false);
  assert.deepEqual(spec.volumes, [{ name: "work", emptyDir: { sizeLimit: "8Mi" } }]);
  assert.equal(spec.containers.length, 1);
  assert.equal(spec.initContainers, undefined);
  assert.equal(spec.containers[0].envFrom, undefined);
  assert.deepEqual(spec.containers[0].env, [{ name: "HOME", value: "/work/home" }]);
  assert.equal(spec.runtimeClassName, gvisor ? "iris-gvisor" : undefined);
  if (gvisor) {
    const { items } = JSON.parse(exec("docker", ["exec", cluster + "-control-plane",
      "crictl", "pods", "--namespace", namespace, "-o", "json"]));
    const current = items.filter((pod: { metadata: { uid: string }; state: string }) =>
      pod.metadata.uid === metadata.uid && pod.state === "SANDBOX_READY");
    assert.equal(current.length, 1);
    assert.equal(current[0].runtimeHandler, "iris-gvisor");
    assert.equal(inside(metadata.name, "uname", "-r"), "4.19.0-gvisor");
    assert.equal(inside(metadata.name, "awk", "NR > 2 {print $1}", "/proc/net/dev"), "lo:");
  }
  console.log({ run, startupMs: Date.now() - started, runtimeClass: spec.runtimeClassName ?? "node default" });
  return { name: String(metadata.name), uid: String(metadata.uid), ip: String(status.podIP) };
}

function isolation(pod: string, run: Run, peer: string, allowed: string, blocked: string) {
  assert.equal(inside(pod, "cat", "/work/tree/index.html"), run);
  if (!gvisor) assert.equal(inside(pod, "wget", "-qO-", "-T", "3", "http://" + allowed + ":8080/"), "allowed");
  for (const ip of gvisor ? [peer, blocked, allowed] : [peer, blocked]) {
    // A failed kubectl exec or an HTTP error must not count as a denied TCP connection.
    const result = inside(pod, "sh", "-ec", 'if wget -T 3 -O - "$1" 2>&1; then exit 1; fi', "probe", "http://" + ip + ":8080/");
    assert.match(result, gvisor ? /network (?:is )?unreachable|no route to host/i : /timed out/i);
  }
  console.log({ run, allowed: gvisor ? "loopback only" : "allowed:8080",
    denied: gvisor ? ["peer:8080", "blocked:8080", "allowed:8080"] : ["peer:8080", "blocked:8080"] });
}

function cleanup(run: Run, uid: string, pod: string, reason: "completed" | "cancelled" | "expired") {
  if (reason === "completed") {
    inside(pod, "touch", "/work/finished");
    k("wait", "--for=jsonpath={.status.phase}=Succeeded", "pod/" + pod, "--timeout=30s");
  }
  const start = Date.now();
  if (reason === "expired") k("wait", "--for=delete", "sandbox/" + run, "--timeout=60s");
  else deleteSandbox(kubectl, run, uid);
  k("wait", "--for=delete", "pod/" + pod, "--timeout=60s");
  assert.equal(k("get", "pod", "-l", "run=" + run, "-o", "name"), "");
  console.log({ run, reason, waitForDeletionMs: Date.now() - start });
}

function probe() {
  create(target("allowed"));
  create(target("blocked"));
  k("wait", "--for=condition=Ready", "pod/allowed", "pod/blocked", "--timeout=120s");
  const allowed = k("get", "pod", "allowed", "-o", "jsonpath={.status.podIP}");
  const blocked = k("get", "pod", "blocked", "-o", "jsonpath={.status.podIP}");
  assert.equal(inside("allowed", "wget", "-qO-", "-T", "3", "http://" + blocked + ":8080/"), "blocked");

  exec("bash", [join(import.meta.dirname, "../network/install.sh"), cluster, "test", allowed]);
  // No NetworkPolicy here: independently test the very first connection.
  assert.equal(k("get", "networkpolicy", "-o", "name"), "");
  assert.match(allowed, /^10\.244\.0\.\d+$/);
  assert.match(blocked, /^10\.244\.0\.\d+$/);
  assert.notEqual(allowed, blocked);
  const probes = [0, 1, 2].map(i => startupProbe(i, allowed, blocked));
  for (const pod of probes) create(pod);
  for (const { metadata: { name } } of probes) {
    k("wait", "--for=jsonpath={.status.phase}=Succeeded", "pod/" + name, "--timeout=40s");
    assert.equal(k("logs", name), "first=blocked allowed=ok");
    k("delete", "pod", name, "--wait=true");
  }
  console.log({ startup: "first connection blocked", pods: probes.length, networkPolicy: false });
  create(gvisor ? { ...networkPolicy, spec: { ...networkPolicy.spec, egress: [] } } : networkPolicy);

  const start = Date.now();
  const deadline = new Date(start + 300_000);
  const uidA = createSandbox(sandbox("run-a", deadline, gvisor));
  const uidB = createSandbox(sandbox("run-b", deadline, gvisor));
  const a = ready("run-a", uidA, start);
  const b = ready("run-b", uidB, start);
  isolation(a.name, "run-a", b.ip, allowed, blocked);
  isolation(b.name, "run-b", a.ip, allowed, blocked);
  assert.equal(inside("allowed", "wget", "-qO-", "-T", "3", "http://" + blocked + ":8080/"), "blocked");
  cleanup("run-a", uidA, a.name, "completed");
  cleanup("run-b", uidB, b.name, "cancelled");

  const restart = Date.now();
  const nextUid = createSandbox(sandbox("run-a", new Date(restart + 20_000), gvisor));
  assert.notEqual(nextUid, uidA);
  const next = ready("run-a", nextUid, restart);
  assert.notEqual(next.uid, a.uid);
  cleanup("run-a", nextUid, next.name, "expired");
  assert.equal(k("get", "sandboxes,pvc,services", "-o", "name"), "");
}

async function probeHarnessPod() {
  create(target("blocked"));
  k("wait", "--for=condition=Ready", "pod/blocked", "--timeout=120s");
  const ip = k("get", "pod", "blocked", "-o", "jsonpath={.status.podIP}");
  assert.match(ip, /^10\.244\.0\.\d{1,3}$/);
  const control = () => assert.equal(inside("blocked", "wget", "-qO-", "-T", "3", "http://" + ip + ":8080/"), "blocked");
  control();
  exec("bash", [join(import.meta.dirname, "../network/install.sh"), cluster, "kiro", ip]);
  create({ ...networkPolicy, spec: { ...networkPolicy.spec, egress: [] } });
  const uid = createSandbox(kiroSandbox(new Date(Date.now() + 600_000)));
  try {
    k("wait", "--for=condition=Ready", "sandbox/run-a", "--timeout=180s");
    const { metadata, spec } = ownedPod("run-a", uid, k("get", "pods", "-l", "run=run-a", "-o", "json"));
    assert.equal(spec.containers[0].image, kiroImage);
    const inPod = (args: string[], input?: string | number) => execFileSync("kubectl", [
      "--kubeconfig", kubeconfig, "--context", "kind-" + cluster, "-n", namespace,
      "exec", ...(input === undefined ? [] : ["-i"]), metadata.name, "--", ...args,
    ], { env, timeout: 120_000, maxBuffer: 256 * 1024, encoding: "utf8",
      stdio: [typeof input === "number" ? input : "pipe", "pipe", "pipe"],
      input: typeof input === "string" ? input : undefined });
    console.log({ pod: metadata.name, uid: metadata.uid, image: spec.containers[0].image });
    if (codex) {
      await checkCodex(inPod, ip, args => spawn("kubectl", [
        "--kubeconfig", kubeconfig, "--context", "kind-" + cluster, "-n", namespace,
        "exec", "-i", metadata.name, "--", ...args,
      ], { env, stdio: "pipe" }), undefined, cancelCodex);
    } else {
      await checkKiroPod(inPod, ip, cancel ? "cancel" : useCredits ? "repair" : "fixed");
    }
    control();
  } finally {
    deleteSandbox(kubectl, "run-a", uid);
    assert.equal(k("get", "pods", "-l", "run=run-a", "-o", "name"), "");
    assert.equal(k("get", "sandboxes,pvc,services", "-o", "name"), "");
    console.log("Harness Sandbox reclaimed");
  }
}

let started = false;
try {
  const version = exec("kind", ["version"]).trim();
  assert.match(version, /\bv0\.33\.0\b/);
  const manifest = controllerManifest();
  console.log({ cluster, version, release });
  started = true; // Reclaim a partially provisioned node on startup failure too.
  exec("kind", ["create", "cluster", "--name", cluster, "--image", nodeImage, "--kubeconfig", kubeconfig, "--wait", "120s"]);
  if (gvisor) {
    console.log(exec("bash", [join(import.meta.dirname, "install-gvisor.sh"), cluster]).trim());
    create({ apiVersion: "node.k8s.io/v1", kind: "RuntimeClass", metadata: { name: "iris-gvisor" }, handler: "iris-gvisor" });
  }
  kubectl(["-n", "kube-system", "rollout", "status", "daemonset/kube-proxy", "--timeout=60s"]);
  kubectl(["-n", "kube-system", "rollout", "status", "deployment/coredns", "--timeout=60s"]);
  console.log(kubectl(["get", "nodes", "-o", "wide"]));
  console.log(kubectl(["-n", "kube-system", "get", "ds", "kindnet", "-o", "jsonpath={.spec.template.spec.containers[*].image}"]));
  installController(kubectl, manifest, kiro || codex ? "kiro" : gvisor ? "gvisor" : "test");
  if (kiro || codex) await probeHarnessPod();
  else probe();
} catch (error) {
  if (started) {
    try { console.error(k("get", "sandboxes,pods,pvc,services,networkpolicies", "-o", "wide")); }
    catch { console.error("Could not list remaining resources"); }
    if (gvisor) {
      try { console.error(k("get", "events", "--field-selector=type=Warning", "-o", "custom-columns=REASON:.reason,MESSAGE:.message").slice(-3000)); }
      catch { console.error("Could not list gVisor warnings"); }
    }
  }
  throw error;
} finally {
  try {
    if (started) exec("kind", ["delete", "cluster", "--name", cluster, "--kubeconfig", kubeconfig]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
