import assert from "node:assert/strict";
import { test } from "node:test";
import { identity } from "./identity.ts";

const revision = "a".repeat(40), digest = "sha256:" + "b".repeat(64);
const image = "ghcr.io/murasame29/iris@" + digest;
const labels = { "app.kubernetes.io/name": "iris-resident" };
const uid = (i: number) => "00000000-0000-4000-8000-" + String(i).padStart(12, "0");

function fixture() {
  const probe = (path: string) => ({ exec: { command: ["node", "-e",
    `fetch("http://127.0.0.1:4317/${path}", { redirect: "error", signal: AbortSignal.timeout(3000) }) ` +
    ".then(r => process.exit(r.status === 204 ? 0 : 1), () => process.exit(1))"] },
    timeoutSeconds: 6, successThreshold: 1, failureThreshold: 3 });
  const spec = () => ({
    automountServiceAccountToken: false, enableServiceLinks: true,
    securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001,
      seccompProfile: { type: "RuntimeDefault" } },
    containers: [{ name: "iris", image, env: [{ name: "IRIS_REVISION", value: revision }],
      livenessProbe: probe("livez"), readinessProbe: probe("readyz"),
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
      volumeMounts: [{ name: "tmp", mountPath: "/tmp" }, { name: "database", mountPath: "/run/iris", readOnly: true }] }],
    volumes: [{ name: "tmp", emptyDir: { sizeLimit: "16Mi" } },
      { name: "database", secret: { secretName: "iris-postgresql", defaultMode: 288, items: [{ key: "password", path: "password" }] } }],
  });
  const status = () => ({ availableReplicas: 1, readyReplicas: 1, replicas: 1, observedGeneration: 1 });
  const meta = (i: number, name: string) => ({ namespace: "iris", name, labels, generation: 1, uid: uid(i) });
  const template = () => ({ metadata: { labels }, spec: spec() });
  const owner = (r: { kind: string; metadata: { name: string; uid: string } }) =>
    [{ controller: true, apiVersion: "apps/v1", kind: r.kind, name: r.metadata.name, uid: r.metadata.uid }];
  const deployment = { kind: "Deployment", apiVersion: "apps/v1", metadata: meta(1, "iris-resident"),
    spec: { replicas: 1, strategy: { type: "Recreate" }, template: template() }, status: { ...status(), updatedReplicas: 1 } };
  const rs = { kind: "ReplicaSet", apiVersion: "apps/v1",
    metadata: { ...meta(2, "iris-resident-5d6df4c856"), ownerReferences: owner(deployment) },
    spec: { replicas: 1, template: template() }, status: status() };
  const pod = { kind: "Pod", apiVersion: "v1", spec: { ...spec(), serviceAccountName: "default" },
    metadata: { ...meta(3, rs.metadata.name + "-ablcd"), ownerReferences: owner(rs) },
    status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }],
      containerStatuses: [{ name: "iris", ready: true, image, imageID: "sha256:" + "d".repeat(64), state: { running: {} } }] } };
  return { deployment, rs, pod, items: [rs, pod, deployment] };
}

test("containerd can put the config digest in image and the manifest in imageID", () => {
  const { items, pod } = fixture();
  const entry = pod.status.containerStatuses[0];
  entry.image = entry.imageID;
  entry.imageID = image;
  assert.equal(identity(items).digest, digest);
  entry.imageID = image.replace(digest, "sha256:" + "e".repeat(64));
  assert.throws(() => identity(items));
  entry.imageID = entry.image;
  assert.throws(() => identity(items));
});

test("admission may add exact Pod owner names once each", () => {
  const { items, pod, rs, deployment } = fixture();
  const env = pod.spec.containers[0].env;
  const owner = { name: "NEW_RELIC_METADATA_KUBERNETES_REPLICASET_NAME", value: rs.metadata.name };
  env.push(owner, { name: "NEW_RELIC_METADATA_KUBERNETES_DEPLOYMENT_NAME", value: deployment.metadata.name });
  assert.equal(identity(items).pod, pod.metadata.name);
  env.push(owner);
  assert.throws(() => identity(items));
  env.pop();
  owner.value = "other";
  assert.throws(() => identity(items));
});

test("one live owner chain permits scoped New Relic metadata and inactive ReplicaSet history", () => {
  const { items, pod, rs } = fixture();
  const old = structuredClone(rs);
  old.metadata.uid = uid(4);
  old.metadata.name = "iris-resident-123456";
  old.spec.replicas = old.status.replicas = old.status.readyReplicas = old.status.availableReplicas = 0;
  old.spec.template.spec.containers[0].image = "old";
  const container = pod.spec.containers[0];
  Object.assign(container, { env: [...container.env,
    { name: "NEW_RELIC_METADATA_KUBERNETES_NODE_NAME", valueFrom: { fieldRef: { apiVersion: "v1", fieldPath: "spec.nodeName" } } },
    { name: "NEW_RELIC_METADATA_KUBERNETES_CLUSTER_NAME", value: "flowers" }] });
  assert.deepEqual(identity([...items, old]), { pod: pod.metadata.name, uid: uid(3), revision, digest });
  old.spec.replicas = 1;
  assert.throws(() => identity([...items, old]));
});

test("a replacement, incomplete rollout, extra Pod or non-ready container cannot be selected", () => {
  const { items, pod } = fixture();
  for (const invalid of [null, [], items.slice(1), [...items, pod], [...items, { kind: "Service" }]]) {
    assert.throws(() => identity(invalid));
  }
  for (const change of [
    ({ deployment: d }) => d.status.updatedReplicas = 0,
    ({ deployment: d }) => d.status.observedGeneration++,
    ({ rs }) => rs.status.availableReplicas = 0,
    ({ rs }) => rs.metadata.ownerReferences[0].uid = uid(4),
    ({ pod: p }) => p.metadata.ownerReferences[0].controller = false,
    ({ pod: p }) => p.metadata.ownerReferences[0].name = "other",
    ({ pod: p }) => p.metadata.namespace = "other",
    ({ pod: p }) => Object.assign(p.metadata, { deletionTimestamp: "now" }),
    ({ pod: p }) => p.status.phase = "Pending",
    ({ pod: p }) => p.status.conditions[0].status = "False",
    ({ pod: p }) => p.status.containerStatuses[0].ready = false,
    ({ pod: p }) => Object.assign(p.status.containerStatuses[0].state, { terminated: {} }),
    ({ pod: p }) => p.status.containerStatuses[0].image = image + "-changed",
  ] as Array<(f: ReturnType<typeof fixture>) => unknown>) {
    const f = fixture();
    change(f);
    assert.throws(() => identity(f.items));
  }
});

test("all three specs must pin the same image, revision, credentials and restricted container", () => {
  for (let i = 0; i < 3; i++) {
    for (const mutate of [
      (s) => s.containers[0].image = image.replace(digest, "sha256:" + "c".repeat(64)),
      (s) => s.containers[0].env[0].value = "b".repeat(40),
      (s) => s.containers[0].env.push({ name: "NODE_OPTIONS", value: "private-diagnostic" }),
      (s) => Object.assign(s.containers[0], { env: [...s.containers[0].env,
        { name: "NEW_RELIC_METADATA_KUBERNETES_POD_NAME", valueFrom: { secretKeyRef: { name: "private-diagnostic" } } }] }),
      (s) => s.containers[0].env.push(s.containers[0].env[0]),
      (s) => s.containers.push(s.containers[0]),
      (s) => Object.assign(s.containers[0], { command: ["sh"] }),
      (s) => Object.assign(s.containers[0], { args: ["other"] }),
      (s) => Object.assign(s.containers[0], { startupProbe: s.containers[0].livenessProbe }),
      (s) => s.containers[0].livenessProbe.exec.command[2] = "private-diagnostic",
      (s) => s.containers[0].readinessProbe = s.containers[0].livenessProbe,
      (s) => Object.assign(s.containers[0].readinessProbe, { httpGet: { path: "/", port: 4317 } }),
      (s) => Object.assign(s.containers[0].livenessProbe.exec, { httpGet: {} }),
      (s) => Object.assign(s.containers[0], { readinessProbe: undefined }),
      (s) => Object.assign(s.containers[0].securityContext, { privileged: true }),
      (s) => s.containers[0].securityContext.readOnlyRootFilesystem = false,
      (s) => s.securityContext.runAsUser = 0,
      (s) => s.automountServiceAccountToken = true,
      (s) => Object.assign(s, { initContainers: [{}] }),
      (s) => s.volumes[1].secret!.secretName = "iris-postgresql-admin",
    ] as Array<(s: ReturnType<typeof fixture>["pod"]["spec"]) => unknown>) {
      const { items, deployment, rs, pod } = fixture();
      mutate([deployment.spec.template.spec, rs.spec.template.spec, pod.spec][i] as typeof pod.spec);
      assert.throws(() => identity(items), { message: "Unverified Iris resident" });
    }
  }
});

test("even matching specs cannot select mutable tags, another registry or an unpinned revision", () => {
  for (const [ref, sha] of [["ghcr.io/murasame29/iris:latest", revision], ["other/iris@" + digest, revision],
    [image, "main"], [image, "0".repeat(40)]]) {
    const { items, pod, rs, deployment } = fixture();
    for (const spec of [pod.spec, rs.spec.template.spec, deployment.spec.template.spec]) {
      spec.containers[0].image = ref;
      spec.containers[0].env[0].value = sha;
    }
    pod.status.containerStatuses[0].image = ref;
    assert.throws(() => identity(items));
  }
});
