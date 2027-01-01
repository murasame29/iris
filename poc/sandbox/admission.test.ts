import assert from "node:assert/strict";
import { test } from "node:test";
import { binding, installAdmission, policy } from "./admission.ts";
import { namespace } from "./resources.ts";

test("admission denial is confined to Pods in the dedicated namespace", () => {
  const selector = { matchLabels: { "kubernetes.io/metadata.name": namespace } };
  assert.equal(policy.spec.failurePolicy, "Fail");
  assert.deepEqual(policy.spec.matchConstraints.namespaceSelector, selector);
  assert.deepEqual(binding.spec.matchResources.namespaceSelector, selector);
  assert.equal(binding.spec.policyName, policy.metadata.name);
  assert.deepEqual(binding.spec.validationActions, ["Deny"]);
  assert.deepEqual(policy.spec.matchConstraints.resourceRules, [
    { apiGroups: [""], apiVersions: ["v1"], resources: ["pods", "pods/ephemeralcontainers"], operations: ["CREATE", "UPDATE"] },
  ]);
});

test("connection failures and unrelated admission errors never count as denial", () => {
  for (const stderr of ["connection refused", "Forbidden", "Iris accepts only emptyDir volumes",
    policy.metadata.name + " failed to evaluate"]) {
    const error = Object.assign(new Error("unexpected rejection"), { stderr });
    assert.throws(() => installAdmission((args, input, capture) => {
      if (args.includes("--dry-run=server")) {
        assert.equal(capture, true);
        assert.equal(JSON.parse(input!).metadata.namespace, namespace);
        throw error;
      }
      return "";
    }), error);
  }
});

test("all negative admission checks are server-side dry runs and require the expected reason", () => {
  const reasons = [1, 1, null, 0, 1, 2, 3, 3, 4];
  installAdmission((args, input) => {
    const obj = JSON.parse(input!);
    if (obj.kind !== "Pod") return "";
    assert.deepEqual(args, ["create", "--dry-run=server", "-f", "-"]);
    if (obj.spec.initContainers) assert.ok(!("readinessProbe" in obj.spec.initContainers[0]));
    const reason = reasons.shift();
    assert.notEqual(reason, undefined);
    if (reason === null) return "";
    throw Object.assign(new Error("rejected"), { stderr: policy.metadata.name + " " + policy.spec.validations[reason!].message });
  });
  assert.equal(reasons.length, 0);
});
