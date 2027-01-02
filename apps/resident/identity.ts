import { isDeepStrictEqual as same } from "node:util";
import { checkMetadata } from "../../poc/network/candidate.ts";

const name = "iris-resident";
const label = "app.kubernetes.io/name";
const uid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const invalid = "Unverified Iris resident";

function check(value: unknown): asserts value {
  if (!value) throw Error(invalid);
}
function object(value: unknown) {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function one(value: unknown) {
  check(Array.isArray(value) && value.length === 1);
  return object(value[0]);
}
function resource(value: unknown) {
  const r = object(value), meta = object(r.metadata);
  check(meta.namespace === "iris" && object(meta.labels)[label] === name && !meta.deletionTimestamp
    && typeof meta.name === "string" && typeof meta.uid === "string" && uid.test(meta.uid)
    && (r.kind === "Pod" ? r.apiVersion === "v1"
      : (r.kind === "Deployment" || r.kind === "ReplicaSet") && r.apiVersion === "apps/v1"));
  return { kind: r.kind, name: meta.name, uid: meta.uid, meta, spec: object(r.spec), status: object(r.status) };
}
type Resource = ReturnType<typeof resource>;

function owned(child: Resource, parent: Resource) {
  const owner = one(child.meta.ownerReferences);
  check(owner.controller === true && owner.apiVersion === "apps/v1" && owner.kind === parent.kind
    && owner.uid === parent.uid && owner.name === parent.name && child.name.startsWith(parent.name + "-"));
}

// Probes execute as the same user as the operator socket. Allow only the deployed
// commands, with timing fields that Kubernetes may default independently.
function probe(value: unknown, endpoint: "livez" | "readyz") {
  const { exec, ...timing } = object(value);
  check(same(exec, { command: ["node", "-e",
    `fetch("http://127.0.0.1:4317/${endpoint}", { redirect: "error", signal: AbortSignal.timeout(3000) }) ` +
    ".then(r => process.exit(r.status === 204 ? 0 : 1), () => process.exit(1))"] }));
  check(Object.entries(timing).every(([key, n]) =>
    ["initialDelaySeconds", "timeoutSeconds", "periodSeconds", "successThreshold", "failureThreshold",
      "terminationGracePeriodSeconds"].includes(key) && Number.isSafeInteger(n)));
}

function version(spec: Record<string, unknown>, replicaSet?: string) {
  // Kubernetes may default the SA name, but no token, extra mount or sidecar is allowed.
  check(spec.automountServiceAccountToken === false && spec.enableServiceLinks === true
    && [spec.serviceAccountName, spec.serviceAccount].every(v => v === undefined || v === "default")
    && !spec.hostNetwork && !spec.hostPID && !spec.hostIPC && !spec.runtimeClassName
    && !spec.initContainers && !spec.ephemeralContainers
    && same(spec.securityContext, { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001,
      seccompProfile: { type: "RuntimeDefault" } }));
  const container = one(spec.containers);
  check(container.name === "iris" && !["command", "args", "workingDir", "envFrom", "lifecycle", "volumeDevices", "startupProbe"]
    .some(k => Object.hasOwn(container, k)));
  probe(container.livenessProbe, "livez");
  probe(container.readinessProbe, "readyz");
  check(same(container.securityContext, { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true,
    capabilities: { drop: ["ALL"] } }));
  check(same(container.volumeMounts, [{ name: "tmp", mountPath: "/tmp" },
    { name: "database", mountPath: "/run/iris", readOnly: true }]));
  check(same(spec.volumes, [{ name: "tmp", emptyDir: { sizeLimit: "16Mi" } },
    { name: "database", secret: { secretName: "iris-postgresql", defaultMode: 0o440,
      items: [{ key: "password", path: "password" }] } }]));
  const { image, env } = container;
  check(typeof image === "string" && /^ghcr\.io\/murasame29\/iris@sha256:[a-f0-9]{64}$/.test(image)
    && !image.endsWith("0".repeat(64)) && Array.isArray(env));
  const entry = one(env.filter(e => e.name === "IRIS_REVISION"));
  const revision = entry.value;
  check(typeof revision === "string" && /^[a-f0-9]{40}$/.test(revision) && !/^0+$/.test(revision)
    && same(entry, { name: "IRIS_REVISION", value: revision }));
  const other = env.filter(e => e !== entry);
  // The flowers admission webhook adds owner names to Deployment-managed Pods only.
  if (replicaSet) {
    for (const [kind, value] of [["DEPLOYMENT", name], ["REPLICASET", replicaSet]]) {
      const key = "NEW_RELIC_METADATA_KUBERNETES_" + kind + "_NAME";
      const i = other.findIndex(e => e.name === key);
      if (i >= 0) check(same(other.splice(i, 1)[0], { name: key, value }));
    }
  }
  checkMetadata(other);
  return { image, revision };
}

export function identity(items: unknown): { pod: string; uid: string; revision: string; digest: string } {
  try {
    check(Array.isArray(items));
    const all = items.map(resource);
    const deployments = all.filter(r => r.kind === "Deployment");
    const pods = all.filter(r => r.kind === "Pod");
    const sets = all.filter(r => r.kind === "ReplicaSet");
    const active = sets.filter(r => r.spec.replicas === 1);
    check(deployments.length === 1 && pods.length === 1 && active.length === 1
      && new Set(all.map(r => r.uid)).size === all.length);
    const [deployment] = deployments, [pod] = pods, [rs] = active;
    check(deployment.name === name && !deployment.spec.paused && object(deployment.spec.strategy).type === "Recreate"
      && deployment.status.updatedReplicas === 1);
    for (const set of sets) {
      owned(set, deployment);
      // Deployment history may include old, fully scaled-down revisions.
      if (set !== rs) check(set.spec.replicas === 0 && set.status.replicas === 0
        && !set.status.readyReplicas && !set.status.availableReplicas);
    }
    owned(pod, rs);
    check(/^iris-resident-[a-z0-9]{1,10}-[a-z0-9]{5}$/.test(pod.name) && pod.name.slice(0, -6) === rs.name);
    const current = version(pod.spec, rs.name);
    for (const controller of [deployment, rs]) {
      const { spec, status, meta } = controller;
      check(spec.replicas === 1 && status.replicas === 1 && status.availableReplicas === 1 && status.readyReplicas === 1
        && !status.unavailableReplicas && Number.isSafeInteger(meta.generation) && status.observedGeneration === meta.generation);
      const template = object(spec.template);
      check(object(object(template.metadata).labels)[label] === name && same(version(object(template.spec)), current));
    }
    const { conditions, containerStatuses, phase } = pod.status;
    check(phase === "Running" && Array.isArray(conditions) && one(conditions.filter(c => c.type === "Ready")).status === "True");
    const status = one(containerStatuses), state = object(status.state);
    // CRI implementations can report the config digest in either field. Require the full
    // pinned manifest reference in the other, and reject conflicting registry references.
    const config = (s: unknown) => typeof s === "string" && /^sha256:[a-f0-9]{64}$/.test(s);
    check(status.name === "iris" && status.ready === true && object(state.running) && !state.terminated && !state.waiting
      && ((status.imageID === current.image && (config(status.image) || status.image === current.image))
        || (status.image === current.image && config(status.imageID))));
    return { pod: pod.name, uid: pod.uid, revision: current.revision, digest: current.image.split("@")[1] };
  } catch {
    // Assertion errors for rejected metadata must never expose environment values.
    throw Error(invalid);
  }
}
