import assert from "node:assert/strict";
import { test } from "node:test";
import { controllerUser } from "./access.ts";
import { policy } from "./admission.ts";
import { namespace, networkGuard } from "./resources.ts";
import { checkWorkloads, installWorkloads, workloadPolicy, type Profile } from "./workloads.ts";

const profiles = ["editor", "test", "kiro", "gvisor"] as const;

test("workload checks select the controller identity, including requests for Pods outside the CNI prefix", () => {
  for (const profile of profiles) {
    const resources: { metadata: { name: string }; spec: typeof policy.spec & { policyName: string } }[] = [];
    installWorkloads((args, input) => {
      assert.deepEqual(args, ["create", "-f", "-"]);
      resources.push(JSON.parse(input!));
      return "";
    }, profile);
    assert.equal(resources.length, 2);
    const [rule, binding] = resources;
    assert.equal(rule.metadata.name, binding.spec.policyName);
    assert.notEqual(rule.metadata.name, policy.metadata.name);
    assert.deepEqual(rule.spec.matchConstraints, policy.spec.matchConstraints);
    assert.equal(rule.spec.failurePolicy, "Fail");
    const { matchConditions, validations } = workloadPolicy(profile).spec;
    assert.deepEqual(matchConditions, [{ name: "controller", expression: "request.userInfo.username == " + JSON.stringify(controllerUser) }]);
    assert.match(validations[0].expression, /name\.startsWith\('run-'\)/);
    assert.match(validations[1].expression, /@sha256:[0-9a-f]{64}/);
    assert.ok(validations[2].expression.includes("iris-" + profile));
    for (const other of profiles) {
      if (other !== profile) assert.ok(!validations[2].expression.includes("iris-" + other));
    }
  }
  assert.throws(() => workloadPolicy("other" as Profile));
});

test("every approved template and each denial are checked as the controller without persisting Pods", () => {
  for (const profile of profiles) {
    const rule = workloadPolicy(profile);
    const reasons = [0, 1, 2, 2, 2, 3, 3, 3, 3, 4];
    if (profile === "gvisor") reasons.push(5);
    let accepted = profile === "test" || profile === "gvisor" ? 2 : 1;
    const requests = new Set<string>();
    checkWorkloads((args, input, capture) => {
      assert.deepEqual(args, ["create", "--dry-run=server", "--as=" + controllerUser, "-f", "-"]);
      assert.equal(capture, true);
      assert.ok(input && !requests.has(input));
      requests.add(input);
      const pod = JSON.parse(input);
      assert.equal(pod.metadata.namespace, namespace);
      if (accepted > 0) {
        assert.ok(pod.spec.containers[0].command[2].startsWith(networkGuard(`iris-${profile}`)));
        assert.equal(pod.spec.runtimeClassName, profile === "gvisor" ? "iris-gvisor" : undefined);
        accepted--;
        return "";
      }
      const index = reasons.shift();
      assert.notEqual(index, undefined);
      if (index === 5) assert.ok(!("runtimeClassName" in pod.spec));
      throw Object.assign(new Error("denied"), { stderr: rule.metadata.name + " " + rule.spec.validations[index!].message });
    }, profile);
    assert.equal(reasons.length, 0);
  }
});

test("an unexpected grant, a generic RBAC denial or a different validation failure stops the controller", () => {
  const rule = workloadPolicy("editor");
  for (const stderr of ["", "Forbidden", rule.metadata.name + " " + rule.spec.validations[1].message]) {
    let calls = 0;
    assert.throws(() => checkWorkloads(() => {
      if (++calls === 1 || !stderr) return "";
      throw Object.assign(new Error("unexpected error"), { stderr });
    }, "editor"), /unexpected error|Missing expected exception/);
    assert.equal(calls, 2);
  }
});
