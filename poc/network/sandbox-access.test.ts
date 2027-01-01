import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSandboxAccess } from "./sandbox-access.ts";

const runs = "iris-runs", system = "agent-sandbox-system";
const sandbox = "agents.x-k8s.io";
const cases = [
  [true, runs, "", "pods", "create"],
  [true, runs, sandbox, "sandboxes", "watch"],
  [true, system, "coordination.k8s.io", "leases", "update"],
  [false, "default", "", "pods", "create"],
  [false, system, "", "pods", "create"],
  [false, "default", sandbox, "sandboxes", "list"],
  [false, runs, "", "secrets", "get"],
  [false, runs, "", "persistentvolumeclaims", "create"],
  [false, runs, "", "services", "create"],
  [false, runs, "rbac.authorization.k8s.io", "rolebindings", "create"],
  [false, runs, "networking.k8s.io", "networkpolicies", "delete"],
  [false, runs, "", "pods", "create", "exec"],
  [false, runs, sandbox, "sandboxes", "create"],
] as const;

test("only non-persistent access reviews are sent for the exact controller and its inherited groups", async () => {
  const calls: unknown[] = [];
  await checkSandboxAccess(async (args, data) => {
    const [allowed] = cases[calls.length];
    calls.push({ args, data });
    return JSON.stringify({ status: { allowed, denied: !allowed } });
  });
  assert.deepEqual(calls, cases.map(([, namespace, group, resource, verb, subresource]) => ({
    args: ["create", "--raw=/apis/authorization.k8s.io/v1/subjectaccessreviews", "-f", "-"],
    data: { apiVersion: "authorization.k8s.io/v1", kind: "SubjectAccessReview", spec: {
      user: "system:serviceaccount:agent-sandbox-system:agent-sandbox-controller",
      groups: ["system:authenticated", "system:serviceaccounts", "system:serviceaccounts:agent-sandbox-system"],
      resourceAttributes: { namespace, group, resource, verb, ...(subresource ? { subresource } : {}) },
    } },
  })));
});

test("a missing grant or any unexpected permission, including pods/exec, stops the probe immediately", async () => {
  for (const [index, [, ns, , resource, verb, subresource]] of cases.entries()) {
    let count = 0;
    const operation = [ns, verb, resource + (subresource ? "/" + subresource : "")].join(" ");
    await assert.rejects(checkSandboxAccess(async () => {
      const [expected] = cases[count];
      return JSON.stringify({ status: { allowed: count++ === index ? !expected : expected } });
    }), error => error instanceof Error && error.message.endsWith(operation));
    assert.equal(count, index + 1);
  }
});

test("inconclusive reviews fail closed without copying API or client diagnostics", async () => {
  for (const reply of [Error("dummy-secret"), "dummy-secret", "null", "{}",
    ...[{}, { allowed: "true" }, { allowed: true, denied: true }, { allowed: true, evaluationError: "dummy-secret" },
    ].map(status => JSON.stringify({ status }))]) {
    let count = 0;
    await assert.rejects(checkSandboxAccess(async () => {
      count++;
      if (reply instanceof Error) throw reply;
      return reply;
    }), error => error instanceof Error && error.message.includes("Controller access") && !error.message.includes("dummy-secret"));
    assert.equal(count, 1);
  }
});
