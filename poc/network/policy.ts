import assert from "node:assert/strict";

type Role = "allowed" | "blocked" | "control" | "run";

function roles(...values: Role[]) {
  return { matchExpressions: [{ key: "role", operator: "In", values }] };
}

export function policies(namespace: string) {
  assert.match(namespace, /^iris-probe-[a-f0-9]{16}$/);
  function policy<T extends object>(name: string, spec: T) {
    return { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name, namespace }, spec };
  }
  function egress(source: Role, ...targets: Role[]) {
    return policy(source + "-egress", {
      podSelector: roles(source), policyTypes: ["Egress"],
      egress: [{ to: [{ podSelector: roles(...targets) }], ports: [{ protocol: "TCP", port: 8080 }] }],
    });
  }
  return [
    policy("default-deny", {
      podSelector: {}, policyTypes: ["Ingress", "Egress"], ingress: [], egress: [],
    }),
    // Both targets accept both clients, so only the run's egress can block its negative control.
    policy("target-ingress", {
      podSelector: roles("allowed", "blocked"), policyTypes: ["Ingress"],
      ingress: [{ from: [{ podSelector: roles("control", "run") }], ports: [{ protocol: "TCP", port: 8080 }] }],
    }),
    egress("control", "allowed", "blocked", "run"),
    egress("run", "allowed"),
  ];
}
