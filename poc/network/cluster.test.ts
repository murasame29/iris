import assert from "node:assert/strict";
import { test } from "node:test";
import { checkMetadata, pod, scope, selectHosts, temporaryNamespace, verifyPod } from "./candidate.ts";
import { cluster, contextName, isolated, remove } from "./cluster.ts";

const uid = "11223344-5566-7788-99aa-bbccddeeff00";
const hosts = ["one", "two", "three", "four"].map(name => ({
  metadata: { labels: { "kubernetes.io/hostname": name, "kubernetes.io/os": "linux", "kubernetes.io/arch": "amd64" } },
  status: { conditions: [{ type: "Ready", status: "True" }] }, spec: {},
}));

test("an explicit context, separate healthy nodes and a ready Cilium DaemonSet are mandatory", async () => {
  assert.equal(contextName(["--context", "operator@lab"]), "operator@lab");
  for (const args of [[], ["--context", ""], ["--context", "--help"], ["--context", "lab", "default"]]) {
    assert.throws(() => contextName(args));
  }
  assert.deepEqual(selectHosts(hosts), ["one", "two", "three"]);
  assert.throws(() => selectHosts([hosts[0], hosts[0]]));
  assert.throws(() => selectHosts([hosts[0], { ...hosts[1], spec: { taints: [{}] } },
    { ...hosts[2], spec: { unschedulable: true } }, { ...hosts[3], status: {
      conditions: [...hosts[3].status.conditions, { type: "MemoryPressure", status: "True" }],
    } }]));
  const calls: string[] = [];
  await assert.rejects(cluster(async args => {
    calls.push(args.slice(0, 2).join(" "));
    return JSON.stringify({ items: hosts, status: { numberReady: 3, desiredNumberScheduled: 4, updatedNumberScheduled: 3 } });
  }, new AbortController().signal));
  assert.deepEqual(calls, ["get nodes", "get ds"]);
});

test("fixed probes refuse extra credentials, admission changes or restarted containers", () => {
  const ns = temporaryNamespace().metadata.name;
  const wanted = pod(ns, "one", "run-0", { blocked: "10.0.0.5", allowed: "10.0.0.6" });
  const live = {
    ...structuredClone(wanted), metadata: { ...wanted.metadata, uid },
    status: { phase: "Running", podIP: "10.0.0.4", containerStatuses: [{ ready: true, restartCount: 0 }] },
  };
  assert.deepEqual(verifyPod(wanted, live), { uid, ip: live.status.podIP });
  assert.match(wanted.spec.containers[0].image, /@sha256:[a-f0-9]{64}$/);
  assert.equal(wanted.spec.securityContext.runAsNonRoot, true);
  assert.deepEqual(wanted.spec.containers[0].securityContext.capabilities.drop, ["ALL"]);
  assert.equal(wanted.spec.containers[0].securityContext.readOnlyRootFilesystem, true);
  assert.equal(wanted.spec.containers[0].securityContext.allowPrivilegeEscalation, false);
  assert.deepEqual(wanted.spec.volumes, [{ name: "work", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } }]);
  for (const change of [{ automountServiceAccountToken: true }, { initContainers: [{}] }, { hostNetwork: true },
    { volumes: [] }, { containers: [...live.spec.containers, live.spec.containers[0]] }, { runtimeClassName: "unexpected" }]) {
    assert.throws(() => verifyPod(wanted, { ...live, spec: { ...live.spec, ...change } }));
  }
  live.status.containerStatuses[0].restartCount++;
  assert.throws(() => verifyPod(wanted, live));
});

test("cleanup uses a UID precondition and verifies disappearance even after a failed probe", async () => {
  let resource = temporaryNamespace(), deleted = false;
  const run = async (args: string[], body?: object) => {
    if (args[0] === "create") resource = body as typeof resource;
    if (args[0] === "delete") {
      assert.deepEqual(args, ["delete", "--raw", "/api/v1/namespaces/" + resource.metadata.name, "-f", "-"]);
      assert.deepEqual(body, { apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid } });
      deleted = true;
    }
    if (deleted && args[0] === "get") {
      assert.ok(args.includes("--ignore-not-found"));
      return "";
    }
    return JSON.stringify({ metadata: { ...resource.metadata, uid } });
  };
  await assert.rejects(isolated(run, async ns => {
    assert.match(ns, scope);
    assert.equal(resource.metadata.labels["pod-security.kubernetes.io/enforce"], "restricted");
    throw Error("probe failed");
  }), /probe failed/);
  assert.equal(deleted, true);
});

test("no deletion after a collision, replacement or invalid scope", async () => {
  for (const collision of [true, false]) {
    let deletions = 0;
    const run = async (args: string[], body?: object) => {
      if (collision) throw Error("already exists");
      if (args[0] === "delete") deletions++;
      const metadata = (body as ReturnType<typeof temporaryNamespace> | undefined)?.metadata ?? saved;
      saved = metadata;
      return JSON.stringify({ metadata: { ...metadata, uid: args[0] === "get" ? uid.replace("11", "ff") : uid } });
    };
    let saved = temporaryNamespace().metadata;
    await assert.rejects(isolated(run, async () => {}), collision ? /already exists/ : /Namespace changed/);
    assert.equal(deletions, 0);
  }
  const never = async () => assert.fail("No API request expected");
  await assert.rejects(remove(never, "default", uid));
  await assert.rejects(remove(never, temporaryNamespace().metadata.name, uid, "../other"));
});

test("admission can label monitoring data without changing Node options or mounting credentials", () => {
  const name = "NEW_RELIC_METADATA_KUBERNETES_NODE_NAME";
  const fieldRef = { apiVersion: "v1", fieldPath: "spec.nodeName" };
  const value = { name, valueFrom: { fieldRef } };
  checkMetadata(undefined);
  checkMetadata([value, { name: "NEW_RELIC_METADATA_KUBERNETES_CONTAINER_NAME", value: "probe" }]);
  for (const entries of [
    [{ name: "NODE_OPTIONS", value: "--help" }], [value, value], [{ name, value: "$(OTHER)" }],
    [{ name, valueFrom: { secretKeyRef: { name: "other", key: "x" } } }],
    [{ name, valueFrom: { fieldRef: { ...fieldRef, fieldPath: "metadata.annotations" } } }],
    [{ name, valueFrom: { fieldRef, configMapKeyRef: { name: "other", key: "x" } } }],
  ]) assert.throws(() => checkMetadata(entries));
});
