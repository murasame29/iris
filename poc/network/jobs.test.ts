import assert from "node:assert/strict";
import { test } from "node:test";
import { job } from "./job.ts";
import { cancel, outcome, ownedPod, verifyJob } from "./jobs.ts";

const ns = "iris-probe-0123456789abcdef";
const uid = "01234567-89ab-4cde-8fab-0123456789ab";
const other = "09876543-21ab-4cde-8fab-0123456789ab";
const first = { allowed: "10.244.0.2", blocked: "10.244.0.3" };

function sample(mode: Parameters<typeof job>[2], userns = true) {
  const manifest = job(ns, "worker", mode, first, userns);
  const run = { mode, uid, manifest };
  const live = { ...structuredClone(manifest), metadata: { ...manifest.metadata, uid }, status: { active: 1 } };
  return { run, live };
}

test("Job identity, cleanup, concurrency and retry limits must survive admission", () => {
  const { run, live } = sample("deadline");
  verifyJob(run, live);
  for (const change of [{ uid: other }, { namespace: "default" }, { name: "run-cancel" },
    { deletionTimestamp: "2026-01-01T00:00:00Z" }]) {
    assert.throws(() => verifyJob(run, { ...live, metadata: { ...live.metadata, ...change } }));
  }
  for (const change of [{ ttlSecondsAfterFinished: 0 }, { activeDeadlineSeconds: 600 },
    { parallelism: 2 }, { completions: 2 }, { backoffLimit: 1 }, { suspend: true }]) {
    assert.throws(() => verifyJob(run, { ...live, spec: { ...live.spec, ...change } }));
  }
});

test("a cancellation must start with exactly one active Job child and no existing result", () => {
  const { run, live } = sample("cancel", false);
  verifyJob(run, live, true);
  for (const change of [{ active: 0 }, { active: 2 }, { succeeded: 1 }, { failed: 1 },
    { conditions: [{ type: "Complete", status: "True" }] }, { conditions: [{ type: "Failed", status: "True" }] }]) {
    assert.throws(() => verifyJob(run, { ...live, status: { ...live.status, ...change } }, true));
  }
});

test("only one ready Pod controlled by this exact Job can supply a peer address", () => {
  const { run, live } = sample("complete");
  const owner = { kind: "Job", controller: true, uid };
  const name = live.metadata.name + "-abcde";
  const metadata = { ...live.spec.template.metadata, name, namespace: ns, uid: other, ownerReferences: [owner] };
  const status = { phase: "Running", podIP: "10.244.0.7", containerStatuses: [{ ready: true, restartCount: 0 }] };
  const pod = { metadata, spec: live.spec.template.spec, status };
  assert.deepEqual(ownedPod(run, [pod]), { name, uid: other, ip: status.podIP });
  assert.equal(ownedPod(run, []), undefined);
  assert.equal(ownedPod(run, [{ ...pod, status: { phase: "Pending" } }]), undefined);
  assert.throws(() => ownedPod(run, [pod, structuredClone(pod)]));
  for (const change of [{ name: "run-cancel-abcde" }, { namespace: "default" },
    { ownerReferences: [{ ...owner, uid: other }] }, { ownerReferences: [{ ...owner, controller: false }] },
    { ownerReferences: [{ ...owner, kind: "ReplicaSet" }] }]) {
    assert.throws(() => ownedPod(run, [{ ...pod, metadata: { ...metadata, ...change } }]));
  }
  for (const phase of ["Failed", "Succeeded"]) {
    assert.throws(() => ownedPod(run, [{ ...pod, status: { ...status, phase } }]));
  }
});

test("only the expected terminal Job condition counts as completion or expiry", () => {
  const { run, live } = sample("complete");
  const complete = { type: "Complete", status: "True" };
  const expired = { type: "Failed", status: "True", reason: "DeadlineExceeded" };
  const success = { ...live, status: { succeeded: 1, conditions: [complete] } };
  assert.equal(outcome(run, { ...live, status: { conditions: [{ ...complete, status: "False" }] } }), undefined);
  assert.equal(outcome(run, success), "Complete");
  assert.throws(() => outcome(run, { ...success, metadata: { ...live.metadata, uid: other } }));
  for (const status of [{ succeeded: 0 }, { succeeded: 2 }, { failed: 1 }, { conditions: [complete, expired] }]) {
    assert.throws(() => outcome(run, { ...success, status: { ...success.status, ...status } }));
  }
  const deadline = sample("deadline");
  const timedOut = { ...deadline.live, status: { failed: 1, conditions: [expired] } };
  assert.equal(outcome(deadline.run, timedOut), "DeadlineExceeded");
  assert.throws(() => outcome(deadline.run, { ...timedOut, status: { ...timedOut.status, succeeded: 1 } }));
  assert.throws(() => outcome(deadline.run, { ...timedOut, status: {
    conditions: [{ ...expired, reason: "BackoffLimitExceeded" }],
  } }));
  assert.throws(() => outcome(sample("cancel").run, success));
});

test("foreground deletion is UID-bound to run-cancel in the probe namespace", async () => {
  const requests: unknown[] = [];
  const mock = async (args: string[], body?: object) => {
    requests.push({ args, body });
    return JSON.stringify(sample("cancel").live);
  };
  await cancel(mock, ns, uid);
  await assert.rejects(cancel(mock, "default", uid));
  await assert.rejects(cancel(mock, ns, ""));
  assert.deepEqual(requests, [{
    args: ["delete", "--raw", "/apis/batch/v1/namespaces/" + ns + "/jobs/run-cancel", "-f", "-"],
    body: { apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid }, propagationPolicy: "Foreground" },
  }]);
});
