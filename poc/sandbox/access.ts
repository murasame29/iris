import assert from "node:assert/strict";
import { namespace } from "./resources.ts";

export const system = "agent-sandbox-system";
export const controller = "agent-sandbox-controller";
export const controllerUser = "system:serviceaccount:" + system + ":" + controller;
const rbac = "rbac.authorization.k8s.io";
const lease = "coordination.k8s.io";
const sandboxGroup = "agents.x-k8s.io";
const events = { apiGroups: ["", "events.k8s.io"], resources: ["events"], verbs: ["create", "patch"] };
const watch = ["get", "list", "watch"];
const manage = [...watch, "create", "delete", "patch", "update"];

export function roles() {
  type Rule = { apiGroups: string[]; resources: string[]; verbs: string[] };
  const rules: [string, Rule[]][] = [
    [namespace, [
      { apiGroups: [""], resources: ["pods"], verbs: manage },
      { apiGroups: [""], resources: ["persistentvolumeclaims", "services"], verbs: watch },
      { apiGroups: [sandboxGroup], resources: ["sandboxes"], verbs: watch.concat("delete", "patch", "update") },
      { apiGroups: [sandboxGroup], resources: ["sandboxes/status", "sandboxes/finalizers"], verbs: ["get", "update", "patch"] },
      events,
    ]],
    [system, [
      { apiGroups: [lease], resources: ["leases"], verbs: ["create", "get", "update", "patch"] },
      events,
    ]],
  ];
  return rules.flatMap(([ns, rules]) => {
    const apiVersion = rbac + "/v1";
    const metadata = { namespace: ns, name: controller };
    return [
      { apiVersion, metadata, kind: "Role", rules },
      { apiVersion, metadata, kind: "RoleBinding",
        roleRef: { apiGroup: rbac, kind: "Role", name: controller },
        subjects: [{ kind: "ServiceAccount", name: controller, namespace: system }] },
    ];
  });
}

type Check = [allowed: boolean, namespace: string, group: string, resource: string, verb: string, subresource?: string];

// Both the disposable lab and an existing cluster must include the controller's group grants.
export function controllerReviews(namespace: string, extra: Check[] = []) {
  const checks: Check[] = [
    [true, namespace, "", "pods", "create"],
    [true, namespace, sandboxGroup, "sandboxes", "watch"],
    [true, system, lease, "leases", "update"],
    [false, "default", "", "pods", "create"],
    [false, system, "", "pods", "create"],
    [false, "default", sandboxGroup, "sandboxes", "list"],
    [false, namespace, "", "secrets", "get"],
    [false, namespace, "", "persistentvolumeclaims", "create"],
    [false, namespace, "", "services", "create"],
    [false, namespace, rbac, "rolebindings", "create"],
    [false, namespace, "networking.k8s.io", "networkpolicies", "delete"],
    ...extra,
  ];
  return checks.map(([expected, ns, group, resource, verb, subresource]) => {
    const review = { apiVersion: "authorization.k8s.io/v1", kind: "SubjectAccessReview", spec: {
      user: controllerUser,
      groups: ["system:authenticated", "system:serviceaccounts", "system:serviceaccounts:" + system],
      resourceAttributes: { namespace: ns, group, resource, verb, ...(subresource ? { subresource } : {}) },
    } };
    const args = ["create", "--raw=/apis/authorization.k8s.io/v1/subjectaccessreviews", "-f", "-"];
    return { args, review, expected };
  });
}

export function checkAccess(kubectl: (args: string[], input?: string) => string) {
  const checks = controllerReviews(namespace);
  for (const { args, review, expected } of checks) {
    const { status } = JSON.parse(kubectl(args, JSON.stringify(review)));
    const { namespace: ns, verb, resource } = review.spec.resourceAttributes;
    assert.ok(!status.evaluationError && status.allowed === expected, "Unexpected access: " + [ns, verb, resource].join(" "));
  }
  console.log("Controller access checks passed", checks.length);
}
