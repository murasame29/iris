import assert from "node:assert/strict";
import { test } from "node:test";
import { deleteSandbox, ownedPod } from "./ownership.ts";
import { namespace } from "./resources.ts";

const run = "run-a";
const uid = "8703d71e-ffaf-4acb-83b9-3c26a125d72e";
const owner = { apiVersion: "agents.x-k8s.io/v1beta1", kind: "Sandbox", name: run, controller: true, uid };
const metadata = { name: "run-a", namespace, uid: "pod-1", labels: { run, role: "run" }, ownerReferences: [owner] };
const status = { phase: "Running", containerStatuses: [{ ready: true, restartCount: 0 }] };
const pod = { metadata, status };
const list = (...items: unknown[]) => JSON.stringify({ items });

test("a matching label cannot substitute for the Sandbox that created the Pod", () => {
  assert.deepEqual(ownedPod(run, uid, list(pod)), pod);
  for (const invalid of [list(), list(pod, pod), list({ status, metadata: { ...metadata, namespace: "other" } }),
    list({ status, metadata: { ...metadata, deletionTimestamp: "2027-01-01T00:00:00Z" } })]) {
    assert.throws(() => ownedPod(run, uid, invalid));
  }
  for (const refs of [[], [owner, owner], [{ ...owner, controller: false }], [{ ...owner, uid: "replaced" }],
    [{ ...owner, name: "run-b" }], [{ ...owner, apiVersion: "other/v1" }], [{ ...owner, kind: "Job" }]]) {
    assert.throws(() => ownedPod(run, uid, list({ status, metadata: { ...metadata, ownerReferences: refs } })));
  }
});

test("a replacement, a restart or loss of readiness invalidates the pending edit", () => {
  assert.deepEqual(ownedPod(run, uid, list(pod), "pod-1"), pod);
  assert.throws(() => ownedPod(run, uid, list(pod), "previous-pod"));
  for (const change of [{ phase: "Failed" }, { containerStatuses: [{ ready: true, restartCount: 1 }] },
    { containerStatuses: [{ ready: false, restartCount: 0 }] }]) {
    assert.throws(() => ownedPod(run, uid, list({ metadata, status: { ...status, ...change } })));
  }
});

test("Sandbox deletion is conditional on the original UID and never retries by name", () => {
  const calls: string[][] = [];
  function command(args: string[], input?: string) {
    calls.push(args);
    if (args[0] === "delete") {
      assert.deepEqual(args, ["delete", "--raw", "/apis/agents.x-k8s.io/v1beta1/namespaces/" + namespace +
        "/sandboxes/run-a", "-f", "-"]);
      assert.deepEqual(JSON.parse(input!), { apiVersion: "v1", kind: "DeleteOptions",
        preconditions: { uid }, propagationPolicy: "Foreground" });
    }
    return "";
  }
  assert.throws(() => deleteSandbox(command, run, ""));
  assert.equal(calls.length, 0);
  deleteSandbox(command, run, uid);
  assert.deepEqual(calls.map(a => a[0]), ["delete", "-n"]);
  assert.ok(calls[1].includes("--for=delete"));
  let attempts = 0;
  assert.throws(() => deleteSandbox(() => { attempts++; throw Error("UID conflict"); }, run, uid), /conflict/);
  assert.equal(attempts, 1);
});
