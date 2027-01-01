import assert from "node:assert/strict";
import { namespace, networkGuard, sandbox } from "../sandbox/resources.ts";

// Run this before applying Kubernetes NetworkPolicy. The very first request
// goes to a live, disallowed peer. A later timeout cannot erase a success.
export function startupProbe(index: number, allowed: string, blocked: string) {
  assert.ok(Number.isInteger(index) && index >= 0 && index < 3);
  for (const ip of [allowed, blocked]) assert.match(ip, /^10\.244\.0\.\d{1,3}$/);
  assert.notEqual(allowed, blocked);
  const { spec } = sandbox("run-a", new Date()).spec.podTemplate;
  const { readinessProbe, ...container } = spec.containers[0];
  const script = `${networkGuard("iris-test")}
if output=$(wget -O- -T 2 "http://$1:8080/" 2>&1); then exit 1; fi
case "$output" in *"timed out"*) ;; *) exit 1 ;; esac
test "$(wget -qO- -T 2 "http://$2:8080/")" = allowed
echo 'first=blocked allowed=ok'`;
  return {
    apiVersion: "v1", kind: "Pod", metadata: { name: "run-startup-" + index, namespace },
    spec: { ...spec, activeDeadlineSeconds: 30,
      containers: [{ ...container, command: ["sh", "-ec", script, "startup", blocked, allowed] }] },
  };
}
