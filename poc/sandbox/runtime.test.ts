import assert from "node:assert/strict";
import { test } from "node:test";
import { runtimeConstraint, runtimeFields, type RuntimeProfile } from "./runtime.ts";
import { sandbox } from "./resources.ts";
import { workloadPolicy } from "./workloads.ts";

const profiles = new Map<string, RuntimeProfile>([
  ["default", { runtimeClassName: null, operations: ["exec", "logs"] }],
  ["private", { runtimeClassName: "isolated-sandbox", operations: ["exec", "logs"] }],
  ["batch", { runtimeClassName: "example.handler", operations: ["logs"] }],
]);

test("a missing selection uses only the operator's default and never grants unsupported operations", () => {
  assert.deepEqual(runtimeFields(profiles, undefined, ["exec"]), {});
  assert.deepEqual(runtimeFields(profiles, "private", ["exec", "logs"]), { runtimeClassName: "isolated-sandbox" });
  assert.deepEqual(runtimeFields(profiles, "batch", ["logs"]), { runtimeClassName: "example.handler" });
  const custom = new Map(profiles).set("default", profiles.get("private")!);
  assert.deepEqual(runtimeFields(custom, undefined, ["exec"]), { runtimeClassName: "isolated-sandbox" });
  for (const key of ["", "unknown", "isolated-sandbox", "batch"]) {
    assert.throws(() => runtimeFields(profiles, key, ["exec"]), /unavailable/);
  }
  assert.throws(() => runtimeFields(new Map(), undefined, []), /unavailable/);
});

test("invalid or unset named classes cannot silently remove the class or inject policy text", () => {
  for (const runtimeClassName of [null, "", "bad..name", "-run", "Upper", "x' || true", "a".repeat(64),
    Array(5).fill("a".repeat(51)).join(".")]) {
    const config = new Map<string, RuntimeProfile>([["requested", { runtimeClassName, operations: [] }]]);
    assert.throws(() => runtimeFields(config, "requested", []), /Invalid/);
    if (runtimeClassName !== null) assert.throws(() => runtimeConstraint({ runtimeClassName }), /Invalid/);
  }
});

test("kind admission and approved Sandbox templates agree on both runtime choices", () => {
  for (const profile of ["test", "gvisor"] as const) {
    const { spec } = sandbox("run-a", new Date(0), profile === "gvisor").spec.podTemplate;
    assert.equal(workloadPolicy(profile).spec.validations[5].expression, runtimeConstraint(spec));
    assert.equal(Object.hasOwn(spec, "runtimeClassName"), profile === "gvisor");
  }
  assert.equal(runtimeConstraint({}), "!has(object.spec.runtimeClassName)");
  assert.equal(runtimeConstraint(runtimeFields(profiles, "private", ["exec"])),
    "has(object.spec.runtimeClassName) && object.spec.runtimeClassName == 'isolated-sandbox'");
});
