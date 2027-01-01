import { deepStrictEqual, ok } from "node:assert/strict";
import { pod, scope, verifyPod, type LivePod } from "./candidate.ts";
import { type Kubectl } from "./cluster.ts";
import { sandboxCommand } from "./peer.ts";

export const namespace = "iris-runs";
export const resource = "sandboxes.agents.x-k8s.io";
const apiVersion = "agents.x-k8s.io/v1beta1";
const label = "iris-probe";
const uidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const selector = (ns: string) => {
  ok(scope.test(ns));
  return label + "=" + ns;
};

// Only the disposable peers accept connections from the probe. Changing the
// permanent namespace's policy here would invalidate the measurement.
export function peerPolicies(ns: string) {
  ok(scope.test(ns));
  const run = {
    namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": namespace } },
    podSelector: { matchLabels: { [label]: ns, role: "run" } },
  };
  const ports = [{ protocol: "TCP", port: 8080 }];
  const policy = (name: string, spec: object) => ({
    apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name, namespace: ns }, spec,
  });
  return [
    policy("probe-receivers", {
      podSelector: { matchExpressions: [{ key: "role", operator: "In", values: ["blocked", "allowed"] }] },
      policyTypes: ["Ingress"], ingress: [{ from: [run], ports }],
    }),
    policy("probe-sender", {
      podSelector: { matchLabels: { role: "control" } },
      policyTypes: ["Egress"], egress: [{ to: [run], ports }],
    }),
  ];
}

export function sandbox(ns: string, host: string, i: number, first: { blocked: string; allowed: string }, deadline: Date) {
  ok(scope.test(ns) && Number.isInteger(i) && i >= 0 && i < 3);
  const marker = `run-${i}` as const;
  const { spec } = pod(ns, host, marker, first);
  spec.containers[0].command = sandboxCommand(marker, first);
  const labels = { [label]: ns, role: "run" };
  return {
    apiVersion, kind: "Sandbox", metadata: { name: ns + "-" + i, namespace, labels },
    spec: {
      shutdownPolicy: "Delete", shutdownTime: deadline.toISOString(), service: false,
      podTemplate: { metadata: { labels }, spec },
    },
  };
}

export type Run = { manifest: ReturnType<typeof sandbox>; uid: string };
export type Current = {
  metadata: { name: string; namespace: string; uid: string; deletionTimestamp?: string };
  spec: { service: boolean; shutdownPolicy: string; shutdownTime: string };
  status?: { conditions?: { type: string; status: string }[] };
};
export type Child = LivePod & { metadata: { ownerReferences?: {
  apiVersion: string; kind: string; name: string; uid: string; controller: boolean;
}[] } };

export function ready(run: Run, current: Current, child?: Child) {
  const { manifest, uid } = run;
  const { name, labels } = manifest.metadata;
  const { metadata, spec, status } = current;
  ok(metadata.name === name && metadata.namespace === namespace && uidPattern.test(uid)
    && metadata.uid === uid && !metadata.deletionTimestamp);
  ok(spec.service === false && spec.shutdownPolicy === "Delete"
    && Date.parse(spec.shutdownTime) === Date.parse(manifest.spec.shutdownTime));
  if (!child) return;
  const owners = child.metadata.ownerReferences?.filter(o => o.controller);
  ok(owners?.length === 1 && owners[0].apiVersion === apiVersion && owners[0].kind === "Sandbox"
    && owners[0].name === name && owners[0].uid === uid);
  ok(child.metadata.labels[label] === labels[label]);
  if (["Failed", "Succeeded"].includes(child.status.phase)) throw Error("Sandbox probe exited before checks");
  if (!status?.conditions?.some(c => c.type === "Ready" && c.status === "True") ||
    !child.status.containerStatuses?.[0]?.ready) return;
  const identity = verifyPod({ metadata: manifest.metadata, spec: manifest.spec.podTemplate.spec }, child);
  ok(child.spec.nodeName);
  return { ...identity, name, node: child.spec.nodeName };
}

export function verifyDeny(items: { metadata: { name: string }; spec: object }[]) {
  ok(items.length === 1 && items[0].metadata.name === "default-deny");
  deepStrictEqual(items[0].spec, { podSelector: {}, policyTypes: ["Ingress", "Egress"] });
}

export async function removeSandbox(k: Kubectl, run: Run) {
  const { metadata } = run.manifest;
  ok(metadata.namespace === namespace && /^iris-probe-[a-f0-9]{16}-[0-2]$/.test(metadata.name) && uidPattern.test(run.uid));
  const path = "/apis/" + apiVersion + "/namespaces/" + namespace + "/sandboxes/" + metadata.name;
  await k(["delete", "--raw", path, "-f", "-"], {
    apiVersion: "v1", kind: "DeleteOptions", propagationPolicy: "Foreground", preconditions: { uid: run.uid },
  });
}
