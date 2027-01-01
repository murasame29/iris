import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanup } from "./sandboxes.ts";
import { namespace, peerPolicies, ready, removeSandbox, sandbox, verifyDeny, type Child } from "./sandbox.ts";

const ns = "iris-probe-1234567890abcdef";
const uid = "01234567-1234-5678-90ab-0123456789ab";
const first = { allowed: "10.1.0.11", blocked: "10.1.0.12" };
const manifest = sandbox(ns, "a", 0, first, new Date("2027-01-02T00:00:00Z"));
const run = { manifest, uid };
const current = { metadata: { ...manifest.metadata, uid }, spec: manifest.spec,
  status: { conditions: [{ type: "Ready", status: "True" }] } };
const owner = { name: manifest.metadata.name, kind: "Sandbox", apiVersion: manifest.apiVersion, uid, controller: true };
const pod: Child = {
  metadata: { ...manifest.metadata, uid: "child", ownerReferences: [owner] },
  spec: { ...manifest.spec.podTemplate.spec, nodeName: "a" },
  status: { phase: "Running", podIP: "10.2.0.9", containerStatuses: [{ ready: true, restartCount: 0 }] },
};

test("probe destinations accept only the matching run group and never relax iris-runs", () => {
  assert.throws(() => peerPolicies(namespace));
  assert.throws(() => sandbox(ns, "a", 3, first, new Date()));
  const policies = peerPolicies(ns);
  assert.ok(policies.every(p => p.metadata.namespace === ns));
  const remote = { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": namespace } },
    podSelector: { matchLabels: { "iris-probe": ns, role: "run" } } };
  const ports = [{ protocol: "TCP", port: 8080 }];
  assert.deepEqual(policies.map(p => p.spec), [
    { podSelector: { matchExpressions: [{ key: "role", operator: "In", values: ["blocked", "allowed"] }] },
      policyTypes: ["Ingress"], ingress: [{ from: [remote], ports }] },
    { podSelector: { matchLabels: { role: "control" } },
      policyTypes: ["Egress"], egress: [{ to: [remote], ports }] },
  ]);
  const deny = { metadata: { name: "default-deny" }, spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"] } };
  verifyDeny([deny]);
  assert.throws(() => verifyDeny([]));
  assert.throws(() => verifyDeny([deny, ...policies]));
  assert.throws(() => verifyDeny([{ ...deny, spec: { ...deny.spec, egress: [{}] } }]));
});

test("a Ready condition cannot replace the original UID, fixed command or deletion deadline", () => {
  assert.equal(ready(run, current), undefined);
  assert.equal(ready(run, { ...current, status: undefined }, pod), undefined);
  assert.deepEqual(ready(run, current, pod), { uid: "child", name: ns + "-0", node: "a", ip: pod.status.podIP });
  for (const change of [{ service: true }, { shutdownPolicy: "Retain" }, { shutdownTime: "2027-01-02T00:00:01Z" }]) {
    assert.throws(() => ready(run, { ...current, spec: { ...current.spec, ...change } }, pod));
  }
  for (const change of [{ uid: "replacement" }, { kind: "Job" }, { controller: false }, { name: ns + "-1" }]) {
    assert.throws(() => ready(run, current, { ...pod,
      metadata: { ...pod.metadata, ownerReferences: [{ ...owner, ...change }] } }));
  }
  const changed = structuredClone(pod);
  changed.spec.containers[0].command = ["sh"];
  assert.throws(() => ready(run, current, changed));
});

test("cleanup is limited to the created UID, including partial failure and replacement races", async () => {
  let deleted = 0;
  await cleanup(async (args, body) => {
    if (args[0] === "delete") {
      assert.deepEqual(args, ["delete", "--raw", "/apis/agents.x-k8s.io/v1beta1/namespaces/iris-runs/sandboxes/" + ns + "-0", "-f", "-"]);
      assert.deepEqual(body, { apiVersion: "v1", kind: "DeleteOptions", propagationPolicy: "Foreground", preconditions: { uid } });
      deleted++;
      return "";
    }
    return args.includes("--ignore-not-found") ? JSON.stringify(current) : '{"items":[]}';
  }, ns, [run]);
  assert.equal(deleted, 1);
  await assert.rejects(cleanup(async args => {
    if (args[0] === "delete") deleted++;
    return JSON.stringify({ metadata: { ...current.metadata, uid: "replaced" } });
  }, ns, [run]), /identity changed/);
  assert.equal(deleted, 1);
  await assert.rejects(removeSandbox(async () => assert.fail(), { ...run, uid: "" }));
  await assert.rejects(removeSandbox(async () => assert.fail(), { uid, manifest: {
    ...manifest, metadata: { ...manifest.metadata, name: "unrelated" } } }));
});
