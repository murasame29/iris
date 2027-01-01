import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { isIPv4 } from "node:net";
import { serverCommand } from "./peer.ts";

const image = "docker.io/library/node:24.11.1-alpine@sha256:682368d8253e0c3364b803956085c456a612d738bd635926d73fa24db3ce53d7";
export const scope = /^iris-probe-[0-9a-f]{16}$/;
export const marker = "iris-network-probe";

export function temporaryNamespace() {
  const name = "iris-probe-" + randomBytes(8).toString("hex");
  return { apiVersion: "v1", kind: "Namespace", metadata: { name, labels: {
    "app.kubernetes.io/managed-by": marker, "pod-security.kubernetes.io/enforce": "restricted",
  } } };
}

type Node = {
  metadata: { labels: Record<string, string> };
  spec: { unschedulable?: boolean; taints?: unknown[] };
  status: { conditions: { type: string; status: string }[] };
};

export function selectHosts(nodes: Node[]) {
  const hosts = nodes.filter(({ metadata: { labels }, spec, status: { conditions } }) =>
    !spec.unschedulable && !spec.taints?.length && labels["kubernetes.io/os"] === "linux"
    && labels["kubernetes.io/arch"] === "amd64" && labels["kubernetes.io/hostname"]
    && conditions.some(c => c.type === "Ready" && c.status === "True")
    && conditions.every(c => !c.type.endsWith("Pressure") || c.status === "False")
  ).map(node => node.metadata.labels["kubernetes.io/hostname"]);
  if (new Set(hosts).size !== hosts.length || hosts.length < 2) throw Error("Need two distinct healthy schedulable nodes");
  return hosts.slice(0, 3);
}

export type Peer = Parameters<typeof serverCommand>[0];
export function pod(namespace: string, host: string, name: Peer, first?: { blocked: string; allowed: string }) {
  assert.match(namespace, scope);
  const run = name.startsWith("run-");
  const role = run ? "run" : name;
  return {
    apiVersion: "v1", kind: "Pod", metadata: { namespace, name, labels: { role } },
    spec: {
      nodeSelector: { "kubernetes.io/hostname": host },
      automountServiceAccountToken: false, enableServiceLinks: false, restartPolicy: "Never",
      activeDeadlineSeconds: 300, terminationGracePeriodSeconds: 1,
      securityContext: {
        runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [{
        name: "probe", image, imagePullPolicy: "IfNotPresent", command: serverCommand(name, first),
        securityContext: {
          allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] },
        },
        resources: {
          requests: { cpu: "25m", memory: "32Mi" },
          limits: { cpu: "250m", memory: "96Mi", "ephemeral-storage": "16Mi" },
        },
        ...(run && { volumeMounts: [{ name: "work", mountPath: "/work" }] }),
      }],
      ...(run && { volumes: [{ name: "work", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } }] }),
    },
  };
}

type Spec = ReturnType<typeof pod>["spec"];
type LivePod = {
  metadata: { name: string; namespace: string; uid: string; labels: Record<string, string> };
  spec: Spec & {
    initContainers?: unknown[]; ephemeralContainers?: unknown[]; hostNetwork?: boolean; runtimeClassName?: string;
  };
  status: { phase: string; podIP?: string; containerStatuses?: { ready: boolean; restartCount: number }[] };
};

// Fail if admission injected a sidecar, a mount, or changed the tested isolation settings.
export function verifyPod(want: ReturnType<typeof pod>, live: LivePod) {
  const { metadata, spec, status } = live;
  const container = spec.containers[0], expected = want.spec.containers[0];
  assert.equal(metadata.name, want.metadata.name);
  assert.equal(metadata.namespace, want.metadata.namespace);
  assert.equal(metadata.labels.role, want.metadata.labels.role);
  assert.ok(metadata.uid && !spec.hostNetwork && !spec.runtimeClassName);
  assert.ok(!spec.initContainers?.length && !spec.ephemeralContainers?.length && spec.containers.length === 1);
  assert.equal(spec.automountServiceAccountToken, false);
  assert.equal(spec.enableServiceLinks, false);
  assert.equal(spec.restartPolicy, "Never");
  assert.equal(spec.activeDeadlineSeconds, want.spec.activeDeadlineSeconds);
  assert.deepEqual(spec.nodeSelector, want.spec.nodeSelector);
  assert.deepEqual(spec.securityContext, want.spec.securityContext);
  assert.deepEqual(spec.volumes ?? [], want.spec.volumes ?? []);
  assert.deepEqual(container.volumeMounts ?? [], expected.volumeMounts ?? []);
  assert.deepEqual(container.securityContext, expected.securityContext);
  assert.deepEqual(container.command, expected.command);
  assert.equal(container.image, expected.image);
  assert.ok(status.phase === "Running" && status.podIP && isIPv4(status.podIP));
  assert.ok(status.containerStatuses?.length === 1 && status.containerStatuses[0].ready
    && status.containerStatuses[0].restartCount === 0);
  return { uid: metadata.uid, ip: status.podIP };
}
