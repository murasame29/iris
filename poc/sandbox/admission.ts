import assert from "node:assert/strict";
import { namespace, target } from "./resources.ts";

const apiVersion = "admissionregistration.k8s.io/v1";
const name = "iris-no-credentials";
const scope = { matchLabels: { "kubernetes.io/metadata.name": namespace } };

// The controller can create Pods. Denying direct Secret reads alone is insufficient.
const validations = [
  { expression: "has(object.spec.automountServiceAccountToken) && !object.spec.automountServiceAccountToken"
      + " && object.spec.serviceAccountName == 'default'", message: "Iris requires tokenless default service account" },
  { expression: "!has(object.spec.volumes) || object.spec.volumes.all(v, has(v.emptyDir))",
    message: "Iris accepts only emptyDir volumes" },
  { expression: "(!has(object.spec.initContainers) || size(object.spec.initContainers) == 0)"
      + " && (!has(object.spec.ephemeralContainers) || size(object.spec.ephemeralContainers) == 0)"
      + " && size(object.spec.containers) == 1", message: "Iris requires one container" },
  { expression: "object.spec.containers.all(c, (!has(c.envFrom) || size(c.envFrom) == 0)"
      + " && (!has(c.env) || c.env.all(e, !has(e.valueFrom))))", message: "Iris requires literal environment variables" },
  { expression: "!has(object.spec.imagePullSecrets) || size(object.spec.imagePullSecrets) == 0",
    message: "Iris rejects image pull secrets" },
];

export const policy = {
  apiVersion, kind: "ValidatingAdmissionPolicy", metadata: { name }, spec: {
    failurePolicy: "Fail",
    matchConstraints: {
      namespaceSelector: scope,
      resourceRules: [{ apiGroups: [""], apiVersions: ["v1"], resources: ["pods", "pods/ephemeralcontainers"],
        operations: ["CREATE", "UPDATE"] }],
    }, validations,
  },
};
export const binding = {
  apiVersion, kind: "ValidatingAdmissionPolicyBinding", metadata: { name }, spec: {
    policyName: name, validationActions: ["Deny"], matchResources: { namespaceSelector: scope },
  },
};

export type Kubectl = (args: string[], input?: string, captureError?: boolean) => string;

export function installAdmission(kubectl: Kubectl) {
  for (const resource of [policy, binding]) kubectl(["create", "-f", "-"], JSON.stringify(resource));
  const pod = target("allowed");
  const spec = pod.spec;
  const container = spec.containers[0];
  function dryRun(changes: object) {
    kubectl(["create", "--dry-run=server", "-f", "-"], JSON.stringify({
      ...pod, metadata: { name: "iris-dry-run", namespace }, spec: { ...spec, ...changes },
    }), true);
  }
  function denied(changes: object, reason: number) {
    try {
      dryRun(changes);
      return false;
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr ?? "";
      if (!stderr.includes(name) || !stderr.includes(validations[reason].message)) throw error;
      return true;
    }
  }
  // The API server observes policy changes asynchronously. No RoleBinding
  // or controller exists during this synchronization step.
  const secret = { volumes: [{ name: "work", secret: { secretName: "dummy" } }] };
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 20 && !denied(secret, 1); i++) Atomics.wait(pause, 0, 0, 250);
  assert.ok(denied(secret, 1), "Admission policy did not take effect");
  dryRun({});
  assert.ok(denied({ automountServiceAccountToken: true }, 0));
  assert.ok(denied({ volumes: [{ name: "work", projected: { sources: [
    { serviceAccountToken: { path: "token", expirationSeconds: 600 } },
  ] } }] }, 1));
  const { readinessProbe, ...init } = container;
  assert.ok(denied({ initContainers: [{ ...init, name: "other" }] }, 2));
  assert.ok(denied({ containers: [{ ...container, envFrom: [{ secretRef: { name: "dummy" } }] }] }, 3));
  assert.ok(denied({ containers: [{ ...container, env: [
    { name: "SECRET", valueFrom: { secretKeyRef: { name: "dummy", key: "value" } } },
  ] }] }, 3));
  assert.ok(denied({ imagePullSecrets: [{ name: "dummy" }] }, 4));
  console.log("Pod admission checks passed: 1 allowed and 7 denied");
}
