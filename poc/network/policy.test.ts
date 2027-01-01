import assert from "node:assert/strict";
import { test } from "node:test";
import { policies } from "./policy.ts";

const namespace = "iris-probe-1234567890abcdef";

test("probe policies isolate every pod in one disposable namespace", () => {
  for (const invalid of ["default", "iris-m0", namespace.slice(0, -1), namespace + "0", namespace + "\n",
    namespace.toUpperCase(), namespace.replace("abcdef", "abcdeg")]) {
    assert.throws(() => policies(invalid));
  }
  const resources = policies(namespace);
  assert.equal(new Set(resources.map(p => p.metadata.name)).size, resources.length);
  for (const p of resources) {
    assert.equal(p.apiVersion, "networking.k8s.io/v1");
    assert.equal(p.kind, "NetworkPolicy");
    assert.equal(p.metadata.namespace, namespace);
  }
  assert.deepEqual(resources[0].spec, {
    podSelector: {}, policyTypes: ["Ingress", "Egress"], ingress: [], egress: [],
  });
});

test("TCP 8080 probe matrix isolates run egress and ingress independently", () => {
  const roles = ["control", "run", "allowed", "blocked"];
  function selected(selector: object): string[] {
    assert("matchExpressions" in selector && Array.isArray(selector.matchExpressions));
    const values = selector.matchExpressions[0].values;
    assert.deepEqual(selector, { matchExpressions: [{ key: "role", operator: "In", values }] });
    assert(Array.isArray(values) && values.length && values.every(v => roles.includes(v)));
    return values;
  }

  const ingress = new Set<string>(), egress = new Set<string>();
  for (const { spec } of policies(namespace).slice(1)) {
    const local = selected(spec.podSelector);
    const incoming = "ingress" in spec;
    assert.deepEqual(spec.policyTypes, [incoming ? "Ingress" : "Egress"]);
    const rules = incoming ? spec.ingress : spec.egress;
    for (const rule of rules) {
      const peers = "from" in rule ? rule.from : rule.to;
      assert.deepEqual(rule.ports, [{ protocol: "TCP", port: 8080 }]);
      assert.equal(peers.length, 1);
      assert.deepEqual(Object.keys(peers[0]), ["podSelector"]); // no namespaceSelector or ipBlock
      for (const role of local) for (const peer of selected(peers[0].podSelector)) {
        if (incoming) ingress.add(peer + ">" + role);
        else egress.add(role + ">" + peer);
      }
    }
  }
  for (const source of roles) for (const target of roles) {
    const pair = source + ">" + target;
    const from = ["control>allowed", "control>blocked", "run>allowed", "run>blocked"].includes(pair);
    const to = ["control>allowed", "control>blocked", "run>allowed", "control>run"].includes(pair);
    assert.equal(ingress.has(pair), from, "ingress " + pair);
    assert.equal(egress.has(pair), to, "egress " + pair);
  }
});
