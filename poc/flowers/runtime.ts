import { deepStrictEqual, ok } from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { CleanupError } from "../ci/isolated.ts";
import type { Report } from "../ci/verify.ts";
import { containsCredential } from "../harness/kiro-edit.ts";
import { restrictedSpec, selectHosts, verifyPod } from "../network/candidate.ts";
import { kubectl, until, type Kubectl } from "../network/cluster.ts";
import { namespace, resource, verifyDeny, type Child } from "../network/sandbox.ts";
import { verifyInstallation } from "../network/sandboxes.ts";
import { sandboxEdit } from "./proposal.ts";
import { checkWorker, editWorker } from "./worker.ts";

export type Stage = "baseline" | "edit" | "check";
export const context = "admin@flowers";
export const addPath = "fixtures/add/add.js";
export const functional = (name: string, path: string) => name === "murasame29/iris" && path === addPath;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const apiVersion = "agents.x-k8s.io/v1beta1";
const boot = [
  "node", "-e",
  'const fs = require("node:fs"); if (process.getuid() !== 10001 || process.cwd() !== "/work" || ' +
    'fs.readdirSync(".").length || fs.existsSync("/var/run/secrets/kubernetes.io/serviceaccount/token") || ' +
    'fs.existsSync("/var/run/docker.sock")) process.exit(1); setInterval(() => {}, 60000);',
];
const worker = ["node", "--permission", "--allow-fs-read=/work", "--allow-fs-write=/work",
  "--input-type=module", "--experimental-vm-modules", "--no-warnings", "-e"];
export const workflowSha = createHash("sha1").update(JSON.stringify([worker, checkWorker])).digest("hex");

export function template(host: string, stage: Stage, deadline: number) {
  const name = "iris-" + stage + "-" + randomBytes(10).toString("hex");
  const labels = { role: "run", "app.kubernetes.io/managed-by": "iris", "iris-stage": stage };
  const spec = restrictedSpec(host, boot, true);
  const { requests, limits } = spec.containers[0].resources;
  const container = { ...spec.containers[0], name: "worker", workingDir: "/work",
    resources: { requests: { ...requests, "ephemeral-storage": limits["ephemeral-storage"] }, limits } };
  return {
    apiVersion, kind: "Sandbox", metadata: { name, namespace, labels },
    spec: {
      service: false, shutdownPolicy: "Delete", shutdownTime: new Date(Math.floor(deadline / 1000) * 1000).toISOString(),
      podTemplate: { metadata: { labels }, spec: { ...spec, containers: [container] } },
    },
  };
}

type Manifest = ReturnType<typeof template>;
type Lease = { manifest: Manifest; uid: string; stage: Stage; pod?: string; used: boolean };

export function flowersRuntime(selected: string, k: Kubectl = kubectl(selected)) {
  if (selected !== context) throw Error("Explicit flowers context required");
  const local: Kubectl = (args, body) => k(["-n", namespace, ...args], body);
  const get = async (...args: string[]) => JSON.parse(await local(["get", ...args, "-o", "json"]));
  const leases = new Map<string, Lease>();
  let nsUid: string | undefined;
  let hosts: string[] = [];
  let next = 0;

  async function prepare(signal: AbortSignal) {
    signal.throwIfAborted();
    const current = await verifyInstallation(k);
    ok(uuid.test(current) && (!nsUid || nsUid === current));
    nsUid = current;
    hosts = selectHosts(JSON.parse(await k(["get", "nodes", "-o", "json"])).items);
    signal.throwIfAborted();
  }

  async function policy() {
    ok(nsUid && JSON.parse(await k(["get", "namespace", namespace, "-o", "json"])).metadata.uid === nsUid);
    verifyDeny((await get("networkpolicy")).items);
    ok((await get("ciliumnetworkpolicies")).items.length === 0);
  }

  async function inspect(lease: Lease, signal: AbortSignal) {
    signal.throwIfAborted();
    const { manifest, uid } = lease;
    const { name, labels } = manifest.metadata;
    const obj = await get(resource, name);
    ok(obj.metadata.name === name && obj.metadata.namespace === namespace && obj.metadata.uid === uid
      && !obj.metadata.deletionTimestamp && obj.spec.service === false && obj.spec.shutdownPolicy === "Delete"
      && Date.parse(obj.spec.shutdownTime) === Date.parse(manifest.spec.shutdownTime)
      && Date.now() < Date.parse(obj.spec.shutdownTime));
    if (!obj.status?.conditions?.some((c: { type: string; status: string }) => c.type === "Ready" && c.status === "True")) return;
    const pod: Child = await get("pod", name);
    const owners = pod.metadata.ownerReferences?.filter(o => o.controller);
    ok(owners?.length === 1 && owners[0].apiVersion === apiVersion && owners[0].kind === "Sandbox"
      && owners[0].uid === uid && owners[0].name === name && uuid.test(pod.metadata.uid)
      && (!lease.pod || pod.metadata.uid === lease.pod));
    for (const [key, value] of Object.entries(labels)) ok(pod.metadata.labels[key] === value);
    const spec = manifest.spec.podTemplate.spec;
    verifyPod({ metadata: manifest.metadata, spec }, pod);
    const container = pod.spec.containers[0];
    ok("workingDir" in container && container.workingDir === "/work");
    deepStrictEqual(container.resources, spec.containers[0].resources);
    const endpoint = await local(["get", "ciliumendpoint", name, "-o", "json", "--ignore-not-found"]);
    if (!endpoint.trim()) return;
    const cep = JSON.parse(endpoint);
    if (cep.status?.state !== "ready") return;
    ok(cep.metadata.ownerReferences?.some((owner: { uid: string; kind: string }) =>
      owner.uid === pod.metadata.uid && owner.kind === "Pod"));
    signal.throwIfAborted();
    lease.pod = pod.metadata.uid;
    return true;
  }

  async function remove(uid: string) {
    const lease = leases.get(uid);
    if (!lease) throw new CleanupError("Unknown Sandbox");
    const { name } = lease.manifest.metadata;
    const read = (kind: string) => local(["get", kind, name, "--ignore-not-found", "-o", "json"]);
    try {
      const raw = await read(resource);
      if (raw.trim()) {
        const { metadata } = JSON.parse(raw);
        ok(metadata.uid === uid && metadata.name === name && metadata.namespace === namespace);
        if (!metadata.deletionTimestamp) {
          const path = "/apis/" + apiVersion + "/namespaces/" + namespace + "/sandboxes/" + name;
          await k(["delete", "--raw", path, "-f", "-"], { apiVersion: "v1", kind: "DeleteOptions",
            preconditions: { uid }, propagationPolicy: "Foreground" });
        }
      }
      await until(async () => !(await read(resource)).trim() && !(await read("pod")).trim() ? true : undefined);
      leases.delete(uid);
    } catch { throw new CleanupError("Sandbox removal could not be confirmed"); }
  }

  async function create(stage: Stage, deadline: number, signal: AbortSignal) {
    signal.throwIfAborted();
    ok(nsUid && hosts.length && Number.isSafeInteger(deadline) && deadline > Date.now() + 3000);
    await policy();
    const manifest = template(hosts[next++ % hosts.length], stage, Math.min(deadline, Date.now() + 280_000));
    signal.throwIfAborted();
    const result = JSON.parse(await local(["create", "-f", "-", "-o", "json"], manifest));
    const { uid, name } = result.metadata;
    ok(name === manifest.metadata.name && result.metadata.namespace === namespace && uuid.test(uid) && !leases.has(uid));
    const lease = { uid, manifest, stage, used: false };
    leases.set(uid, lease);
    try {
      await until(() => inspect(lease, signal), 75_000);
      signal.throwIfAborted();
      return uid as string;
    } catch (error) {
      await remove(uid);
      throw error;
    }
  }

  async function invoke(uid: string, stage: Stage, input: object, signal: AbortSignal) {
    const lease = leases.get(uid);
    ok(lease && !lease.used && lease.stage === stage);
    lease.used = true;
    await policy();
    ok(await inspect(lease, signal));
    signal.throwIfAborted();
    const result = await local(["exec", "-i", lease.manifest.metadata.name, "-c", "worker", "--",
      ...worker, stage === "edit" ? editWorker : checkWorker], input);
    await policy();
    ok(Buffer.byteLength(result) <= 256 * 1024 && await inspect(lease, signal));
    signal.throwIfAborted();
    return result;
  }

  async function edit(uid: string, path: string, source: string, candidate: string, signal: AbortSignal) {
    const nonce = randomUUID();
    const edit = sandboxEdit(source, candidate);
    const result = await invoke(uid, "edit", { nonce, path, source, ...edit }, signal);
    if (result !== JSON.stringify({ nonce, text: candidate }) + "\n") throw Error("Invalid Sandbox edit");
    return (JSON.parse(result) as { text: string }).text;
  }

  async function check(uid: string, stage: "baseline" | "check", sha: string, name: string, path: string,
    source: string, signal: AbortSignal): Promise<Report> {
    ok(/^[a-f0-9]{40}$/.test(sha) && !/^0+$/.test(sha) && !containsCredential(source));
    const nonce = randomUUID();
    const tests = functional(name, path) ? 4 : 2;
    // Only the known Iris sample gets the extra two functional checks.
    const target = tests === 2 && path === addPath ? "add.js" : path;
    const result = await invoke(uid, stage, { nonce, path: target, source }, signal);
    for (let passed = 0; passed <= tests; passed++) {
      if (result === JSON.stringify({ nonce, tests, passed }) + "\n") {
        return { sha, runId: uid, tests, passed, exit: 0, status: tests === passed ? "passed" : "failed", log: [] };
      }
    }
    throw Error("Invalid Sandbox check");
  }

  return { prepare, create, edit, check, remove };
}
export type Flowers = ReturnType<typeof flowersRuntime>;
