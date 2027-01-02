import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { CleanupError } from "../ci/isolated.ts";
import type { Kubectl } from "../network/cluster.ts";
import { namespace, resource } from "../network/sandbox.ts";
import { addPath, context, flowersRuntime, template, type Stage } from "./runtime.ts";
import { checkWorker, editWorker } from "./worker.ts";

type Manifest = ReturnType<typeof template>;
type Lease = { manifest: Manifest; uid: string; podUid: string };
type Request = { nonce: string; path: string; source: string; before?: string; after?: string; candidate?: string };
const signal = new AbortController().signal;
const sha = "b".repeat(40);
const repo = "murasame29/iris";
const path = "docs/private-marker.md";
const source = "input-marker-before\n", candidate = "input-marker-after\n";
const ready = { conditions: [{ type: "Ready", status: "True" }] };
const hosts = ["worker-a", "worker-b"];
const items = (items: object[]) => JSON.stringify({ items });

// Exercise the real installation, Pod and policy validators. No kubectl process is started.
function cluster() {
  const active = new Map<string, Lease>();
  const created: Lease[] = [], deleted: string[] = [], requests: Request[] = [], commands: string[][] = [];
  const state = {
    ns: randomUUID(), fault: "", onCreate() {}, onExec() {},
    reply: (r: Request) => {
      const tests = r.path === addPath ? 4 : 2;
      return JSON.stringify(r.before === undefined
        ? { nonce: r.nonce, tests, passed: tests }
        : { nonce: r.nonce, text: r.source.replace(r.before, () => r.after!) }) + "\n";
    },
  };
  const k: Kubectl = async (raw, body) => {
    commands.push(raw);
    const local = raw[0] === "-n";
    if (local) assert.equal(raw[1], "iris-runs");
    const args = local ? raw.slice(2) : raw;
    const [verb, kind, name] = args;
    if (verb === "create") {
      assert.ok(local);
      assert.deepEqual(args, ["create", "-f", "-", "-o", "json"]);
      const manifest = structuredClone(body as Manifest);
      assert.equal(manifest.apiVersion, "agents.x-k8s.io/v1beta1");
      assert.equal(manifest.kind, "Sandbox");
      assert.equal(manifest.metadata.namespace, "iris-runs");
      assert.match(manifest.metadata.name, /^iris-(baseline|edit|check)-[0-9a-f]{20}$/);
      const lease = { manifest, uid: randomUUID(), podUid: randomUUID() };
      created.push(lease);
      active.set(manifest.metadata.name, lease);
      state.onCreate();
      return JSON.stringify({ metadata: { ...manifest.metadata, uid: lease.uid } });
    }
    if (verb === "delete") {
      const entry = active.get(name.split("/").at(-1)!);
      assert.ok(entry);
      assert.deepEqual(raw, ["delete", "--raw", "/apis/agents.x-k8s.io/v1beta1/namespaces/iris-runs/sandboxes/"
        + entry.manifest.metadata.name, "-f", "-"]);
      assert.deepEqual(body, { apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid: entry.uid },
        propagationPolicy: "Foreground" });
      deleted.push(entry.uid);
      active.delete(entry.manifest.metadata.name);
      return "";
    }
    if (verb === "exec") {
      assert.ok(local);
      const lease = active.get(name);
      assert.ok(lease);
      const stage = lease.manifest.metadata.labels["iris-stage"];
      assert.deepEqual(args, ["exec", "-i", name, "-c", "worker", "--", "node", "--permission",
        "--allow-fs-read=/work", "--allow-fs-write=/work", "--input-type=module", "--experimental-vm-modules",
        "--no-warnings", "-e", stage === "edit" ? editWorker : checkWorker]);
      const request = structuredClone(body as Request);
      assert.match(request.nonce, /^[a-f0-9-]{36}$/);
      requests.push(request);
      state.onExec();
      return state.reply(request);
    }
    assert.equal(verb, "get");
    assert.equal(body, undefined);
    switch (kind) {
      case "namespace":
        assert.equal(name, namespace);
        return JSON.stringify({ metadata: { name, uid: state.ns, labels: {
          "pod-security.kubernetes.io/enforce": state.fault === "unrestricted" ? "baseline" : "restricted",
        } } });
      case "networkpolicy":
        if (!local) assert.deepEqual(args.slice(2, 4), ["-n", namespace]);
        return items([{ metadata: { name: "default-deny" }, spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"],
          ...(state.fault === "egress" && { egress: [{}] }) } }]);
      case "ciliumnetworkpolicies": return items(state.fault === "cnp" ? [{}] : []);
      case "deployment":
        assert.deepEqual(args.slice(2, 5), ["agent-sandbox-controller", "-n", "agent-sandbox-system"]);
        return JSON.stringify({ status: { availableReplicas: 1, updatedReplicas: 1 }, spec: { template: { spec: {
          serviceAccountName: name, containers: [{ args: ["--namespace=iris-runs", "--leader-election-namespace=agent-sandbox-system"] }],
        } } } });
      case "validatingadmissionpolicy": return JSON.stringify({ spec: { failurePolicy: "Fail" } });
      case "validatingadmissionpolicybinding":
        return JSON.stringify({ spec: { policyName: "iris-runs-pods", validationActions: ["Deny"], matchResources: {
          namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": namespace } },
        } } });
      case "nodes": return items(hosts.map(host => ({ spec: {}, status: ready, metadata: { labels: {
        "kubernetes.io/hostname": host, "kubernetes.io/os": "linux", "kubernetes.io/arch": "amd64",
      } } })));
    }
    assert.ok(local);
    const entry = active.get(name);
    if (!entry) {
      assert.ok(args.includes("--ignore-not-found"));
      if (kind === "pod" && state.fault === "unconfirmed") throw Error("unavailable");
      return "";
    }
    const { manifest, uid, podUid } = entry;
    if (kind === resource) {
      const current = state.fault === "replacement" ? randomUUID() : uid;
      return JSON.stringify({ ...manifest, metadata: { ...manifest.metadata, uid: current }, status: ready });
    }
    if (kind === "pod") {
      const spec = structuredClone(manifest.spec.podTemplate.spec);
      if (state.fault === "token") spec.automountServiceAccountToken = true;
      if (state.fault === "cwd") spec.containers[0].workingDir = "/";
      if (state.fault === "storage") spec.containers[0].resources.requests["ephemeral-storage"] = "1Gi";
      if (state.fault === "sidecar") spec.containers.push(spec.containers[0]);
      const owner = { apiVersion: manifest.apiVersion, kind: "Sandbox", name, controller: true,
        uid: state.fault === "owner" ? randomUUID() : uid };
      return JSON.stringify({ metadata: { ...manifest.metadata, uid: podUid, ownerReferences: [owner] }, spec,
        status: { phase: "Running", podIP: "10.0.0.17", containerStatuses: [{ ready: true, restartCount: 0 }] } });
    }
    assert.equal(kind, "ciliumendpoint");
    if (state.fault === "missing") return "";
    return JSON.stringify({ metadata: { name, namespace, ownerReferences: [{ apiVersion: "v1", name, kind: "Pod",
      uid: state.fault === "endpoint" ? randomUUID() : podUid }] }, status: { state: state.fault === "pending" ? "waiting" : "ready" } });
  };
  const runtime = flowersRuntime(context, k);
  const create = (stage: Stage) => runtime.create(stage, Date.now() + 600_000, signal);
  const edit = (uid: string) => runtime.edit(uid, path, source, candidate, signal);
  return { k, runtime, state, created, deleted, requests, commands, active, create, edit };
}

test("only the explicit context, pinned restricted namespace and unchanged default deny may launch", async () => {
  const { runtime, k, state, created, commands, create } = cluster();
  assert.throws(() => flowersRuntime("other", k));
  await assert.rejects(create("edit"));
  await assert.rejects(runtime.prepare(AbortSignal.abort()));
  assert.deepEqual(commands, []);
  state.fault = "unrestricted";
  await assert.rejects(runtime.prepare(signal));
  state.fault = "";
  await runtime.prepare(signal);
  for (state.fault of ["egress", "cnp"]) await assert.rejects(create("check"));
  state.fault = "";
  await assert.rejects(runtime.create("edit", Date.now() + 1000, signal));
  await assert.rejects(runtime.create("edit", Date.now() + 30_000, AbortSignal.abort()));
  state.ns = randomUUID();
  await assert.rejects(create("baseline"));
  await assert.rejects(runtime.prepare(signal));
  assert.equal(created.length, 0);
});

test("each stage uses a fresh bounded Sandbox, one fixed stdin-only command and UID-guarded foreground deletion", async () => {
  const { runtime, state, create, edit, created, requests, commands, deleted, active } = cluster();
  await runtime.prepare(signal);
  const baseline = await create("baseline");
  state.reply = r => JSON.stringify({ nonce: r.nonce, tests: 4, passed: 2 }) + "\n";
  const before = await runtime.check(baseline, "baseline", sha, repo, addPath, source, signal);
  assert.deepEqual(before, { sha, runId: baseline, tests: 4, passed: 2, exit: 0, status: "failed", log: [] });
  await runtime.remove(baseline);
  const uid = await create("edit");
  await assert.rejects(runtime.check(uid, "check", sha, repo, addPath, source, signal));
  state.reply = r => JSON.stringify({ nonce: r.nonce, text: candidate }) + "\n";
  const runs = await Promise.allSettled([edit(uid), edit(uid)]);
  assert.deepEqual(runs.filter(r => r.status === "fulfilled"), [{ status: "fulfilled", value: candidate }]);
  assert.deepEqual(requests[1], { nonce: requests[1].nonce, path, source, before: "before", after: "after" });
  await runtime.remove(uid);
  await assert.rejects(runtime.remove(uid), CleanupError);
  const after = await create("check");
  state.reply = r => JSON.stringify({ nonce: r.nonce, tests: 4, passed: 4 }) + "\n";
  const report = await runtime.check(after, "check", sha, repo, addPath, candidate, signal);
  assert.deepEqual(report, { sha, runId: after, tests: 4, passed: 4, exit: 0, status: "passed", log: [] });
  await runtime.remove(after);
  assert.deepEqual(deleted, [baseline, uid, after]);
  assert.equal(active.size, 0);
  assert.equal(new Set(requests.map(r => r.nonce)).size, 3);
  assert.deepEqual(requests.map(r => r.path), [addPath, path, addPath]);
  assert.doesNotMatch(JSON.stringify(commands), /input-marker|private-marker/);
  assert.deepEqual(created.map(({ manifest }) => manifest.spec.podTemplate.spec.nodeSelector["kubernetes.io/hostname"]),
    [hosts[0], hosts[1], hosts[0]]);
  for (const { manifest } of created) {
    const { spec } = manifest;
    assert.equal(spec.service, false);
    assert.equal(spec.shutdownPolicy, "Delete");
    assert.ok(Date.parse(spec.shutdownTime) <= Date.now() + 280_000);
    assert.equal(spec.podTemplate.spec.automountServiceAccountToken, false);
    assert.equal(spec.podTemplate.spec.containers[0].workingDir, "/work");
    const { requests, limits } = spec.podTemplate.spec.containers[0].resources;
    assert.equal(requests["ephemeral-storage"], limits["ephemeral-storage"]);
    assert.ok(commands.some(args => args.includes("pod") && args.includes(manifest.metadata.name) && args.includes("--ignore-not-found")));
  }
});

test("large changes send just the original and candidate on stdin, then verify the exact result", async () => {
  const { runtime, create, state, requests, commands } = cluster();
  await runtime.prepare(signal);
  const source = "### Before: private-marker\n".repeat(600);
  const candidate = source.replaceAll("Before", "After");
  const uid = await create("edit");
  for (const bad of [source, "", "x\0", "a".repeat(32769), "ghp_" + "x".repeat(36)]) {
    await assert.rejects(runtime.edit(uid, "README.md", source, bad, signal));
  }
  assert.equal(requests.length, 0);
  state.reply = r => JSON.stringify({ nonce: r.nonce, text: r.candidate }) + "\n";
  assert.equal(await runtime.edit(uid, "README.md", source, candidate, signal), candidate);
  assert.deepEqual(requests, [{ nonce: requests[0].nonce, path: "README.md", source, candidate }]);
  assert.doesNotMatch(JSON.stringify(commands), /private-marker/);
  await runtime.remove(uid);
  const altered = await create("edit");
  state.reply = r => JSON.stringify({ nonce: r.nonce, text: source }) + "\n";
  await assert.rejects(runtime.edit(altered, "README.md", source, candidate, signal), /Invalid Sandbox edit/);
  await runtime.remove(altered);
});

test("another repository with the same path receives only the two static checks", async () => {
  const { runtime, create, requests } = cluster();
  await runtime.prepare(signal);
  const uid = await create("check");
  const result = await runtime.check(uid, "check", sha, "lab/other", addPath, source, signal);
  assert.deepEqual(requests[0], { nonce: requests[0].nonce, path: "add.js", source });
  assert.equal(result.tests, 2);
  assert.equal(result.status, "passed");
  await runtime.remove(uid);
});

test("policy, Pod or Cilium drift consumes the lease without running a command", async () => {
  const { runtime, create, edit, state, created, requests } = cluster();
  await runtime.prepare(signal);
  for (const fault of ["egress", "cnp", "owner", "token", "cwd", "storage", "sidecar", "endpoint", "pending", "missing", "pod"]) {
    const uid = await create("edit");
    if (fault === "pod") created.at(-1)!.podUid = randomUUID();
    state.fault = fault;
    await assert.rejects(edit(uid));
    state.fault = "";
    await assert.rejects(edit(uid));
    await runtime.remove(uid);
  }
  assert.deepEqual(requests, []);
});

test("failure or cancellation after creation cleans up the exact Sandbox and refuses replacement UIDs", async () => {
  const { runtime, create, state, created, deleted, edit, requests } = cluster();
  await runtime.prepare(signal);
  state.fault = "endpoint";
  await assert.rejects(create("edit"));
  assert.deepEqual(deleted, [created[0].uid]);
  state.fault = "";
  const stop = new AbortController();
  state.onCreate = () => stop.abort();
  await assert.rejects(runtime.create("edit", Date.now() + 90_000, stop.signal));
  assert.deepEqual(deleted, created.map(c => c.uid));
  const uid = await create("edit");
  state.fault = "replacement";
  await assert.rejects(edit(uid));
  await assert.rejects(runtime.remove(uid), CleanupError);
  assert.ok(!deleted.includes(uid));
  assert.equal(requests.length, 0);
  state.fault = "unconfirmed";
  await assert.rejects(runtime.remove(uid), CleanupError);
  state.fault = "";
  await runtime.remove(uid);
  assert.equal(deleted.filter(d => d === uid).length, 1);
});

test("a valid-looking reply cannot survive a Pod replacement or the Sandbox deadline", async t => {
  const { runtime, create, state, created, requests, edit } = cluster();
  await runtime.prepare(signal);
  const uid = await create("edit");
  state.onExec = () => { created[0].podUid = randomUUID(); };
  await assert.rejects(edit(uid));
  await runtime.remove(uid);
  const stale = await create("edit");
  const end = Date.parse(created[1].manifest.spec.shutdownTime);
  t.mock.method(Date, "now", () => end);
  await assert.rejects(edit(stale));
  await runtime.remove(stale);
  assert.equal(requests.length, 1);
});

test("stale, extra, oversized, altered or inconsistent replies never authorize a second execution", async () => {
  const { runtime, create, edit, state, requests } = cluster();
  await runtime.prepare(signal);
  for (const fault of ["wrong-edit", "old-nonce", "extra", "counts", "oversize", "partial"]) {
    const stage = fault === "wrong-edit" ? "edit" : "check";
    const uid = await create(stage);
    state.reply = ({ nonce }) => {
      if (fault === "wrong-edit") return JSON.stringify({ nonce, text: candidate + "!" }) + "\n";
      if (fault === "oversize") return "x".repeat(256 * 1024 + 1);
      const frame = JSON.stringify({ nonce: fault === "old-nonce" ? randomUUID() : nonce,
        tests: fault === "counts" ? 2 : 4, passed: fault === "counts" ? 2 : 4 }) + "\n";
      return fault === "partial" ? frame.trim() : fault === "extra" ? frame + frame : frame;
    };
    const invoke = () => stage === "edit" ? edit(uid) : runtime.check(uid, "check", sha, repo, addPath, source, signal);
    await assert.rejects(invoke());
    await assert.rejects(invoke());
    await runtime.remove(uid);
  }
  assert.equal(requests.length, 6);
});
