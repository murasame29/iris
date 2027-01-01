import assert from "node:assert/strict";
import { runtimeFields, type RuntimeProfile } from "./runtime.ts";

// The disposable kind lab has two fixed templates. Other clusters provide
// their own profiles and checks without changing the common resolver.
const labRuntimes = new Map<string, RuntimeProfile>([
  ["default", { runtimeClassName: null, operations: ["exec", "logs"] }],
  ["gvisor", { runtimeClassName: "iris-gvisor", operations: ["exec", "logs"] }],
]);

export const namespace = "iris-m0";
export const release = "v1.0.15";
export const releaseSha256 = "6a53e333b2215da7e80ae64e540b19186ce4fe077faa49588964b36742aa48ac";
export const nodeImage = "kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5";
const image = "registry.k8s.io/e2e-test-images/busybox:1.36.1-1@sha256:a9155b13325b2abef48e71de77bb8ac015412a566829f621d06bfae5c699b1b9";

export const networkPolicy = {
  apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy",
  metadata: { name: "run-isolation", namespace },
  spec: {
    podSelector: { matchLabels: { role: "run" } },
    policyTypes: ["Ingress", "Egress"],
    ingress: [],
    egress: [{
      to: [{ podSelector: { matchLabels: { role: "allowed" } } }],
      ports: [{ protocol: "TCP", port: 8080 }],
    }],
  },
};

// The CNI sets the alias only after it has installed the Pod's network rules.
export function networkGuard(profile: "iris-test" | "iris-editor" | "iris-kiro" | "iris-gvisor") {
  // runsc --network=none exposes only its virtual loopback, not the CNI's eth0.
  if (profile === "iris-gvisor") return `test "$(uname -r)" = 4.19.0-gvisor && test "$(awk 'NR > 2 {print $1}' /proc/net/dev)" = lo: || { echo "Missing iris-gvisor isolation" >&2; exit 1; }`;
  return `test "$(cat /sys/class/net/eth0/ifalias)" = ${profile} || { echo "Missing ${profile} network guard" >&2; exit 1; }`;
}

// Start only on a fresh volume. Never serve the synthetic credential over HTTP.
const script = `
test ! -e /work/home
test ! -e /work/tree
test ! -e /var/run/docker.sock
test ! -e /var/run/secrets/kubernetes.io/serviceaccount/token
test "$(id -u)" -eq 10001
mkdir /work/home /work/tree
echo dummy > /work/home/.credential
echo "$1" > /work/tree/index.html
httpd -f -p 8080 -h /work/tree &
until test -f /work/finished; do sleep 1; done
`;

function podSpec(name: Run | "allowed" | "blocked", gvisor = false) {
  const isRun = name !== "allowed" && name !== "blocked";
  const guard = networkGuard(gvisor ? "iris-gvisor" : "iris-test");
  const check = `${guard}
body="$(wget -qO- -T 1 http://127.0.0.1:8080/)"
test "$body" = "$1"`;
  return {
    ...runtimeFields(labRuntimes, gvisor ? "gvisor" : undefined, ["exec"]),
    automountServiceAccountToken: false, enableServiceLinks: false, restartPolicy: "Never",
    terminationGracePeriodSeconds: 2,
    securityContext: {
      runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001,
      seccompProfile: { type: "RuntimeDefault" },
    },
    containers: [{
      name: "probe", image, command: ["sh", "-ec", isRun ? guard + "\n" + script : script, "probe", name],
      env: [{ name: "HOME", value: "/work/home" }],
      readinessProbe: isRun
        ? { exec: { command: ["sh", "-ec", check, "ready", name] }, periodSeconds: 1, timeoutSeconds: 2 }
        : { httpGet: { port: 8080, path: "/" }, periodSeconds: 1 },
      securityContext: {
        allowPrivilegeEscalation: false, readOnlyRootFilesystem: true,
        capabilities: { drop: ["ALL"] },
      },
      resources: { limits: { cpu: gvisor ? "1" : "250m", memory: gvisor ? "256Mi" : "64Mi", "ephemeral-storage": "32Mi" } },
      volumeMounts: [{ name: "work", mountPath: "/work" }],
    }],
    volumes: [{ name: "work", emptyDir: { sizeLimit: "8Mi" } }],
  };
}

export function target(name: "allowed" | "blocked") {
  return { apiVersion: "v1", kind: "Pod", metadata: { name, namespace, labels: { role: name } }, spec: podSpec(name) };
}

export type Run = "run-a" | "run-b";

export function sandbox(name: Run, shutdownTime: Date, gvisor = false) {
  assert(name === "run-a" || name === "run-b");
  return {
    apiVersion: "agents.x-k8s.io/v1beta1", kind: "Sandbox",
    metadata: { name, namespace },
    spec: {
      shutdownPolicy: "Delete", shutdownTime: shutdownTime.toISOString(), service: false,
      podTemplate: { metadata: { labels: { role: "run", run: name } }, spec: podSpec(name, gvisor) },
    },
  };
}

// Only the fixed input, test failure count and edit request enter the Pod.
// The orchestrator retains the temporary kubeconfig and internal Git credentials.
export function editSandbox(deadline: Date) {
  const guard = networkGuard("iris-editor");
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

// Debian bookworm, linux/amd64. Kiro's locally installed executables are never in the image.
export const kiroImage = "docker.io/library/node@sha256:cad9fdc84bf7bd827819f1f86f2b34290cf5e90abbedac56a157340c6f966d46";

export function kiroSandbox(deadline: Date) {
  const run = editSandbox(deadline);
  const pod = run.spec.podTemplate.spec;
  const container = pod.containers[0];
  const guard = networkGuard("iris-kiro");
  container.image = kiroImage;
  container.command = ["sh", "-ec", `${guard}
test "$(id -u)" = 10001
test ! -e /var/run/secrets/kubernetes.io/serviceaccount/token
test ! -e /var/run/docker.sock
umask 077
mkdir /work/home /work/bin
exec sleep 600`];
  container.readinessProbe.exec.command = ["sh", "-ec", guard + "\ntest -d /work/bin && test -d /work/home"];
  container.resources.limits = { cpu: "1", memory: "768Mi", "ephemeral-storage": "768Mi" };
  pod.volumes[0].emptyDir.sizeLimit = "512Mi";
  return run;
}
