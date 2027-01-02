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
    spec: restrictedSpec(host, serverCommand(name, first), run),
  };
}

export function restrictedSpec(host: string, command: string[], run: boolean) {
  return {
    nodeSelector: { "kubernetes.io/hostname": host },
    automountServiceAccountToken: false, enableServiceLinks: false, restartPolicy: "Never",
    activeDeadlineSeconds: 300, terminationGracePeriodSeconds: 1,
    securityContext: {
      runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001,
      seccompProfile: { type: "RuntimeDefault" },
    },
    containers: [{
      name: "probe", image, imagePullPolicy: "IfNotPresent", command,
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
  };
}

type Spec = Omit<ReturnType<typeof pod>["spec"], "activeDeadlineSeconds"> & {
  activeDeadlineSeconds?: number; hostUsers?: boolean;
};
export type LivePod = {
  metadata: { name: string; namespace: string; uid: string; labels: Record<string, string>; deletionTimestamp?: string };
  spec: Spec & {
    nodeName?: string; hostPID?: boolean; hostIPC?: boolean;
    initContainers?: unknown[]; ephemeralContainers?: unknown[]; hostNetwork?: boolean; runtimeClassName?: string;
  };
  status: { phase: string; podIP?: string; containerStatuses?: { ready: boolean; restartCount: number }[] };
};

// Some clusters annotate workloads for monitoring. Accept only these six metadata
// fields, never arbitrary variables, envFrom, Secret or ConfigMap references.
export function checkMetadata(env: unknown) {
  if (env === undefined) return;
  assert.ok(Array.isArray(env));
  const names = new Set<string>();
  for (const entry of env) {
    const name = entry.name;
    assert.ok(typeof name === "string" && !names.has(name) &&
      /^NEW_RELIC_METADATA_KUBERNETES_(CLUSTER_NAME|NODE_NAME|NAMESPACE_NAME|POD_NAME|CONTAINER_NAME|CONTAINER_IMAGE_NAME)$/.test(name));
    names.add(name);
    if (entry.valueFrom !== undefined) {
      const field = entry.valueFrom?.fieldRef;
      assert.ok(["spec.nodeName", "metadata.namespace", "metadata.name"].includes(field?.fieldPath));
      assert.deepEqual(entry, { name, valueFrom: { fieldRef: { apiVersion: "v1", fieldPath: field.fieldPath } } });
    } else {
      assert.ok(typeof entry.value === "string" && /^[a-zA-Z0-9_./:@-]{1,512}$/.test(entry.value));
      assert.deepEqual(entry, { name, value: entry.value });
    }
  }
}

// Fail if admission injected a sidecar, a mount, or changed the tested isolation settings.
export function verifyPod(want: { metadata: { name: string; namespace: string; labels: { role: string } }; spec: Spec }, live: LivePod) {
  const { metadata, spec, status } = live;
  const container = spec.containers[0], expected = want.spec.containers[0];
  assert.equal(metadata.name, want.metadata.name);
  assert.equal(metadata.namespace, want.metadata.namespace);
  assert.equal(metadata.labels.role, want.metadata.labels.role);
  assert.ok(metadata.uid && !metadata.deletionTimestamp && !spec.hostNetwork && !spec.hostIPC && !spec.hostPID && !spec.runtimeClassName);
  for (const key of ["args", "envFrom", "lifecycle", "volumeDevices"]) assert.ok(!Object.hasOwn(container, key));
  checkMetadata("env" in container ? container.env : undefined);
  assert.equal(container.name, expected.name);
  assert.ok(!spec.initContainers?.length && !spec.ephemeralContainers?.length && spec.containers.length === 1);
  assert.equal(spec.automountServiceAccountToken, false);
  assert.equal(spec.enableServiceLinks, false);
  assert.equal(spec.hostUsers ?? true, want.spec.hostUsers ?? true);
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
