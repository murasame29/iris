import assert from "node:assert/strict";
import { test } from "node:test";
import { checkAccess, controller, roles, system } from "./access.ts";
import { scopedManifest } from "./install.ts";
import { namespace } from "./resources.ts";

test("only two namespace-specific RoleBindings grant access to the controller", () => {
  const objects = roles();
  assert.deepEqual(objects.map(entry => entry.kind), ["Role", "RoleBinding", "Role", "RoleBinding"]);
  for (const ns of [namespace, system]) {
    const [role, binding] = objects.filter(item => item.metadata.namespace === ns);
    assert.equal(role.metadata.name, controller);
    assert.ok("roleRef" in binding && "subjects" in binding);
    assert.deepEqual(binding.subjects, [{ kind: "ServiceAccount", namespace: system, name: controller }]);
    assert.deepEqual(binding.roleRef, { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: controller });
  }
  assert.doesNotMatch(JSON.stringify(objects), /ClusterRole|secrets|pods\/exec|networkpolicies|"\*"/);
});

test("the namespace holding the controller cannot be used to create Pods or write workload data", () => {
  const granted = roles().filter(item => "rules" in item);
  assert.equal(granted.length, 2);
  for (const entry of granted) {
    if (!entry.rules) assert.fail();
    const resources = entry.rules.flatMap(rule => rule.resources).sort();
    if (entry.metadata.namespace === system) {
      assert.deepEqual(resources, ["events", "leases"]);
    } else {
      assert.deepEqual(resources, ["events", "persistentvolumeclaims", "pods", "sandboxes",
        "sandboxes/finalizers", "sandboxes/status", "services"]);
      for (const rule of entry.rules) {
        if (rule.resources.includes("services") || rule.resources.includes("persistentvolumeclaims")) {
          assert.deepEqual(rule.verbs, ["get", "list", "watch"]);
        }
        if (rule.resources.includes("sandboxes")) assert.ok(!rule.verbs.includes("create"));
      }
    }
  }
});

test("an unexpected grant, missing permission or inconclusive authorization stops installation", () => {
  for (const status of [{ allowed: false }, { allowed: true }, { allowed: true, evaluationError: "unavailable" }, {}]) {
    let calls = 0;
    assert.throws(() => checkAccess((args, input) => {
      const review = JSON.parse(input!);
      assert.deepEqual(args, ["create", "--raw=/apis/authorization.k8s.io/v1/subjectaccessreviews", "-f", "-"]);
      assert.equal(review.spec.user, "system:serviceaccount:" + system + ":" + controller);
      assert.ok(review.spec.groups.includes("system:serviceaccounts:" + system));
      calls++;
      return JSON.stringify({ status });
    }), /Unexpected access/);
    assert.equal(calls, status.allowed && !status.evaluationError ? 4 : 1);
  }
});

test("a modified upstream manifest cannot introduce an extra binding", () => {
  assert.throws(() => scopedManifest("---\nkind: ClusterRoleBinding\n"));
});
