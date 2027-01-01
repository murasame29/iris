import assert from "node:assert/strict";
import { controllerUser } from "./access.ts";
import { binding, policy, type Kubectl } from "./admission.ts";
import { editSandbox, kiroSandbox, namespace, sandbox } from "./resources.ts";

export type Profile = "test" | "editor" | "kiro" | "gvisor";
const name = "iris-controller-workloads";

function templates(profile: Profile) {
  assert.ok(profile === "editor" || profile === "test" || profile === "kiro" || profile === "gvisor");
  // Only the Pod template is used here. The Sandbox deadline is never submitted.
  const deadline = new Date(0);
  const runs = profile === "kiro" ? [kiroSandbox(deadline)]
    : profile === "editor" ? [editSandbox(deadline)]
    : [sandbox("run-a", deadline, profile === "gvisor"), sandbox("run-b", deadline, profile === "gvisor")];
  return runs.map(run => run.spec.podTemplate);
}

// Only the controller can turn a Sandbox template into a workload. The lab
// administrator independently creates the control Pods and first-packet tests.
export function workloadPolicy(profile: Profile) {
  const allowed = templates(profile);
  const commands = allowed.map(({ metadata, spec }) => {
    const c = spec.containers[0];
    const ready = c.readinessProbe.exec;
    assert.ok(ready);
    return "(object.metadata.labels['run'] == " + JSON.stringify(metadata.labels.run)
      + " && variables.c.command == " + JSON.stringify(c.command)
      + " && variables.c.readinessProbe.exec.command == " + JSON.stringify(ready.command) + ")";
  });
  return {
    ...policy, metadata: { name }, spec: {
      ...policy.spec,
      matchConditions: [{ name: "controller", expression: "request.userInfo.username == " + JSON.stringify(controllerUser) }],
      variables: [{ name: "c", expression: "object.spec.containers[0]" }],
      validations: [
        { expression: "object.metadata.name.startsWith('run-') && object.metadata.labels['role'] == 'run'",
          message: "Iris requires a CNI-managed Run" },
        { expression: "variables.c.image == " + JSON.stringify(allowed[0].spec.containers[0].image),
          message: "Iris requires the pinned workload image" },
        { expression: "has(variables.c.command) && has(variables.c.readinessProbe) && has(variables.c.readinessProbe.exec)"
            + " && (" + commands.join(" || ") + ")", message: "Iris requires the selected Run commands" },
        { expression: "(!has(variables.c.args) || size(variables.c.args) == 0) && !has(variables.c.lifecycle)"
            + " && !has(variables.c.startupProbe) && !has(variables.c.livenessProbe)",
          message: "Iris rejects additional arguments, hooks and probes" },
        { expression: "has(object.spec.enableServiceLinks) && !object.spec.enableServiceLinks"
            + " && has(variables.c.env) && size(variables.c.env) == 1"
            + " && variables.c.env[0].name == 'HOME' && variables.c.env[0].value == '/work/home'",
          message: "Iris requires the fixed workload environment" },
        { expression: profile === "gvisor"
            ? "has(object.spec.runtimeClassName) && object.spec.runtimeClassName == 'iris-gvisor'"
            : "!has(object.spec.runtimeClassName)", message: "Iris requires the selected runtime" },
      ],
    },
  };
}

export function installWorkloads(kubectl: Kubectl, profile: Profile) {
  const link = { ...binding, metadata: { name }, spec: { ...binding.spec, policyName: name } };
  for (const resource of [workloadPolicy(profile), link]) kubectl(["create", "-f", "-"], JSON.stringify(resource));
}

// Run after RBAC is in place, before starting the controller. A broad RBAC
// denial, an unrelated policy or an invalid manifest must never count as a pass.
export function checkWorkloads(kubectl: Kubectl, profile: Profile) {
  const allowed = templates(profile);
  const { metadata, spec } = allowed[0];
  const original = spec.containers[0];
  const rules = workloadPolicy(profile).spec.validations;
  function check(pod: { metadata: object; spec: object }, reason?: number) {
    const input = { apiVersion: "v1", kind: "Pod", ...pod,
      metadata: { name: "run-check", namespace, ...pod.metadata } };
    const submit = () => kubectl(["create", "--dry-run=server", "--as=" + controllerUser, "-f", "-"],
      JSON.stringify(input), true);
    if (reason === undefined) return submit();
    assert.throws(submit, error => {
      const message = (error as { stderr?: string }).stderr ?? "";
      if (!message.includes(name) || !message.includes(rules[reason].message)) throw error;
      return true;
    });
  }
  for (const template of allowed) check(template);
  check({ metadata: { ...metadata, name: "unmanaged" }, spec }, 0);
  function changed(fields: object, reason: number) {
    check({ metadata, spec: { ...spec, containers: [{ ...original, ...fields }] } }, reason);
  }
  changed({ image: "example.invalid/other:latest" }, 1);
  changed({ command: ["sh", "-ec", "exit 0"] }, 2);
  const other = templates(profile === "test" ? "editor" : "test")[0];
  // Vary the command alone so an image rejection cannot mask the result.
  changed({ command: other.spec.containers[0].command }, 2);
  const exec = { command: ["true"] };
  changed({ readinessProbe: { exec } }, 2);
  changed({ args: ["extra"] }, 3);
  changed({ lifecycle: { postStart: { exec } } }, 3);
  changed({ startupProbe: { exec } }, 3);
  changed({ livenessProbe: { exec } }, 3);
  changed({ env: [...original.env, { name: "EXTRA", value: "other" }] }, 4);
  // Omitting runtimeClassName would silently select the node's default runtime.
  if (profile === "gvisor") check({ metadata, spec: { ...spec, runtimeClassName: undefined } }, 5);
  console.log("Controller workload checks passed", { profile, allowed: allowed.length, denied: profile === "gvisor" ? 11 : 10 });
}
