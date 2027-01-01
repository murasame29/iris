import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { deepStrictEqual, ok } from "node:assert";
import { marker, pod, scope, selectHosts, temporaryNamespace, verifyPod, type Peer } from "./candidate.ts";
import { checkCommand } from "./peer.ts";
import { policies } from "./policy.ts";

export function contextName(args: string[]) {
  if (args.length !== 2 || args[0] !== "--context" || !/^[a-zA-Z0-9][\w@.:/-]{0,199}$/.test(args[1])) {
    throw Error("usage: npm run poc:network:cluster -- --context CONTEXT");
  }
  return args[1];
}

export type Kubectl = (args: string[], data?: object) => Promise<string>;
export function kubectl(context: string): Kubectl {
  contextName(["--context", context]);
  return (args, data) => new Promise((resolve, reject) => {
    const child = execFile("kubectl", ["--context=" + context, "--request-timeout=20s", ...args],
      { timeout: 25_000, maxBuffer: 8 * 1024 * 1024 }, (error, output, stderr) => {
        if (!error) return resolve(output);
        // Do not copy API responses, kubeconfig paths or exec arguments into reports.
        const reason = stderr.match(/Forbidden|NotFound|AlreadyExists|Invalid|Unauthorized|timeout|timed out|exit code \d+/i);
        reject(Error("kubectl " + (args[0] === "-n" ? args[2] : args[0]) + " failed" + (reason ? " (" + reason[0] + ")" : "")));
      });
    child.stdin?.on("error", () => {}).end(data ? JSON.stringify(data) : undefined);
  });
}

export async function until<T>(read: () => Promise<T | undefined>, timeout = 60_000) {
  const end = Date.now() + timeout;
  do {
    const ready = await read();
    if (ready !== undefined) return ready;
    await delay(700);
  } while (Date.now() < end);
  throw Error("Timed out");
}

type Resource = { metadata: { name: string; uid: string; labels: Record<string, string> } };
function identity(resource: Resource, name: string) {
  ok(resource.metadata.name === name && resource.metadata.labels["app.kubernetes.io/managed-by"] === marker);
  ok(/^[0-9a-f-]{36}$/.test(resource.metadata.uid));
  return resource.metadata.uid;
}

// The API server must still see the same UID when processing the DELETE.
export async function remove(k: Kubectl, namespace: string, uid: string, run?: string) {
  ok(scope.test(namespace) && /^[0-9a-f-]{36}$/.test(uid));
  ok(run === undefined || /^run-[0-2]$/.test(run));
  const path = "/api/v1/namespaces/" + namespace + (run ? "/pods/" + run : "");
  await k(["delete", "--raw", path, "-f", "-"], { apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid } });
  const target = run ? ["pod", run, "-n", namespace] : ["namespace", namespace];
  await until(async () => (await k(["get", ...target, "--ignore-not-found", "-o", "name"])).trim() ? undefined : true);
}

export async function isolated(k: Kubectl, probe: (namespace: string) => Promise<void>) {
  const manifest = temporaryNamespace(), name = manifest.metadata.name;
  // Never adopt an existing namespace, even if it has our label.
  const created = JSON.parse(await k(["create", "-f", "-", "-o", "json"], manifest));
  const uid = identity(created, name);
  console.error("Temporary namespace " + name + " (" + uid + ")");
  try {
    await probe(name);
  } finally {
    const current = JSON.parse(await k(["get", "namespace", name, "-o", "json"]));
    if (identity(current, name) !== uid) throw Error("Namespace changed, refusing cleanup");
    await remove(k, name, uid);
    console.error("Cleanup verified");
  }
}

type RecordPod = Parameters<typeof verifyPod>[1];
async function setup(k: Kubectl, ns: string, hosts: string[]) {
  const local: Kubectl = (args, data) => k(["-n", ns, ...args], data);
  const active = new Map<Peer, { manifest: ReturnType<typeof pod>; uid: string; ip: string }>();
  const uids = new Set<string>();
  const ip = (name: Peer) => active.get(name)!.ip;
  const check = (from: Peer, to: Peer, allow: boolean) => local(["exec", from, "-c", "probe", "--",
    ...checkCommand(from === to ? "127.0.0.1" : ip(to), allow ? to : "timeout")]);
  const lines = async (name: Peer) => (await local(["logs", name, "-c", "probe"])).trim().split("\n");

  async function inspect() {
    const current: RecordPod[] = JSON.parse(await local(["get", "pods", "-o", "json"])).items;
    ok(current.length === active.size);
    const placements = new Map<string, string>();
    for (const item of current) {
      const host = item.spec.nodeSelector["kubernetes.io/hostname"];
      ok(item.spec.nodeName && (!placements.has(host) || placements.get(host) === item.spec.nodeName));
      placements.set(host, item.spec.nodeName);
    }
    ok(new Set(placements.values()).size === placements.size);
    for (const item of current) {
      const entry = active.get(item.metadata.name as Peer);
      ok(entry && item.metadata.uid === entry.uid);
      const state = verifyPod(entry.manifest, item);
      ok(entry.ip === "" || entry.ip === state.ip);
      entry.ip = state.ip;
    }
    ok(new Set([...active.values()].map(item => item.ip)).size === active.size);
  }

  async function start(names: Peer[], first?: { allowed: string; blocked: string }) {
    for (const [i, name] of names.entries()) {
      const manifest = pod(ns, first ? hosts[i] : hosts[0], name, first);
      const created: Resource = JSON.parse(await local(["create", "-f", "-", "-o", "json"], manifest));
      const { uid } = created.metadata;
      ok(created.metadata.name === name && uid && !uids.has(uid));
      uids.add(uid);
      active.set(name, { manifest, uid, ip: "" });
    }
    await until(async () => {
      const { items } = JSON.parse(await local(["get", "pods", "-o", "json"]));
      for (const { status } of items) {
        const reason = status.containerStatuses?.[0]?.state.waiting?.reason;
        if (["Failed", "Succeeded"].includes(status.phase) || ["ImagePullBackOff", "ErrImagePull",
          "CreateContainerConfigError", "CreateContainerError"].includes(reason)) throw Error(reason ?? "Probe exited");
      }
      if (items.length !== active.size || !items.every((item: RecordPod) =>
          item.status.containerStatuses?.[0]?.ready)) return;
      await inspect();
      for (const name of names) if ((await lines(name))[0] !== "ready") return;
      return true;
    }, 90_000);
  }

  async function controls() {
    await check("control", "allowed", true);
    await check("control", "blocked", true);
  }

  console.error("Creating namespace-scoped policies and controls");
  for (const policy of policies(ns)) await local(["create", "-f", "-"], policy);
  await start(["allowed", "blocked", "control"]);
  await controls();
  return { local, active, ip, check, lines, inspect, start, controls };
}

export type Station = Awaited<ReturnType<typeof setup>>;
async function exercise(k: Kubectl, ns: string, hosts: string[], station: Station) {
  const { active, ip, check, lines, inspect, start, controls } = station;
  const runs = hosts.map((_, i): Peer => `run-${i}`);
  for (let round = 1; round <= 2; round++) {
    console.error("Round " + round + " on " + hosts.length + " nodes");
    await start(runs, { blocked: ip("blocked"), allowed: ip("allowed") });
    for (const name of runs) {
      await check(name, name, true);
      await check("control", name, false);
      for (const other of runs) if (other !== name) await check(name, other, false);
    }
    await controls();
    await inspect();
    for (const name of active.keys()) {
      const accepts = name === "blocked" ? 1 + round : name === "allowed" ? 1 + round * (1 + runs.length)
        : name === "control" ? 0 : 1;
      deepStrictEqual(await lines(name), ["ready", ...Array(accepts).fill("accepted")]);
    }
    console.error("Startup, allowed reply, ingress, run isolation and receiver counts passed");
    if (round === 1) for (const name of runs) {
      await remove(k, ns, active.get(name)!.uid, name);
      active.delete(name);
    }
  }
}

export async function withControls<T>(k: Kubectl, stop: AbortSignal,
    operation: (k: Kubectl, ns: string, hosts: string[], station: Station) => Promise<T>) {
  const hosts = selectHosts(JSON.parse(await k(["get", "nodes", "-o", "json"])).items);
  const { status } = JSON.parse(await k(["get", "ds", "cilium", "-n", "kube-system", "-o", "json"]));
  ok(status.numberReady >= hosts.length && status.numberReady === status.desiredNumberScheduled
    && status.numberReady === status.updatedNumberScheduled);
  stop.throwIfAborted();
  const checked: Kubectl = (args, data) => {
    stop.throwIfAborted();
    return k(args, data);
  };
  let result!: T;
  await isolated(k, async ns => {
    result = await operation(checked, ns, hosts, await setup(checked, ns, hosts));
  });
  stop.throwIfAborted();
  return { nodes: hosts.length, cleanup: "verified", ...result };
}

export async function cluster(k: Kubectl, stop: AbortSignal) {
  const { nodes: n } = await withControls(k, stop, exercise);
  return { nodes: n, startupDenied: 2 * n, startupAllowed: 2 * n, controlConnections: 6,
    ingressDenied: 2 * n, crossRunDenied: 2 * n * (n - 1), freshReplacements: n, cleanup: "verified" };
}

export async function main(run: (k: Kubectl, stop: AbortSignal) => Promise<unknown>, args = process.argv.slice(2)) {
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop.abort());
  try {
    console.log(JSON.stringify(await run(kubectl(contextName(args)), stop.signal)));
  } catch (error) {
    // Report the failing check location without logging assertion data or private object metadata.
    const location = error instanceof Error ? error.stack?.match(/\/(?:network|e2e)\/([\w-]+\.ts:\d+:\d+)/)?.[1] : undefined;
    const message = error instanceof Error && error.name === "Error" ? error.message : "Cluster check failed or interrupted";
    console.error(message + (location ? " (" + location + ")" : ""));
    process.exitCode = 1;
  }
}

if (import.meta.main) await main(cluster);
