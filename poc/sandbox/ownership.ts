import assert from "node:assert/strict";
import { namespace, type Run } from "./resources.ts";

type Owner = { apiVersion: string; kind: string; name: string; uid: string; controller?: boolean };
type Pod = {
  metadata: { namespace: string; name: string; uid: string; labels: Record<string, string>;
    ownerReferences: Owner[]; deletionTimestamp?: string };
  spec: { runtimeClassName?: string; automountServiceAccountToken: boolean; containers: { image: string; env?: unknown[]; envFrom?: unknown[] }[];
    volumes: unknown[]; initContainers?: unknown[] };
  status: { phase: string; podIP: string; containerStatuses: { ready: boolean; restartCount: number }[] };
};

// Labels locate candidates. Only the Sandbox UID returned by create can identify the owner.
export function ownedPod(run: Run, sandboxUid: string, list: string, previousPodUid?: string) {
  const { items }: { items: Pod[] } = JSON.parse(list);
  assert.ok(sandboxUid && Array.isArray(items) && items.length === 1, "Expected one Sandbox Pod");
  const pod = items[0];
  const { metadata, status } = pod;
  assert.ok(metadata.namespace === namespace && metadata.labels?.run === run && metadata.labels.role === "run");
  assert.match(metadata.name, /^run-[a-z0-9-]+$/);
  assert.ok(metadata.uid && !metadata.deletionTimestamp && (previousPodUid === undefined || previousPodUid === metadata.uid));
  const owners = metadata.ownerReferences?.filter(owner => owner.controller === true);
  assert.ok(owners?.length === 1 && owners[0].apiVersion === "agents.x-k8s.io/v1beta1"
    && owners[0].kind === "Sandbox" && owners[0].name === run && owners[0].uid === sandboxUid,
    "Pod does not belong to the created Sandbox");
  assert.ok(status.phase === "Running" && status.containerStatuses?.length === 1
    && status.containerStatuses[0].ready && status.containerStatuses[0].restartCount === 0);
  return pod;
}

// The API server must still see this exact instance when it processes the deletion.
export function deleteSandbox(kubectl: (args: string[], input?: string) => string, run: Run, uid: string) {
  assert.ok((run === "run-a" || run === "run-b") && /^[a-f0-9-]{36}$/.test(uid));
  const path = "/apis/agents.x-k8s.io/v1beta1/namespaces/" + namespace + "/sandboxes/" + run;
  kubectl(["delete", "--raw", path, "-f", "-"], JSON.stringify({
    apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid }, propagationPolicy: "Foreground",
  }));
  kubectl(["-n", namespace, "wait", "--for=delete", "sandbox/" + run, "--timeout=60s"]);
}
