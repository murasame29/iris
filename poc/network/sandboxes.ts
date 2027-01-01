import { deepStrictEqual, ok } from "node:assert/strict";
import { main, until, withControls, type Kubectl } from "./cluster.ts";
import { checkCommand } from "./peer.ts";
import { checkSandboxAccess } from "./sandbox-access.ts";
import { namespace, peerPolicies, ready, removeSandbox, resource, sandbox, selector, verifyDeny,
  type Child, type Current, type Run } from "./sandbox.ts";

export async function verifyInstallation(k: Kubectl) {
  const get = async (...args: string[]) => JSON.parse(await k(["get", ...args, "-o", "json"]));
  const system = "agent-sandbox-system", admission = "iris-runs-pods";
  const ns = await get("namespace", namespace);
  ok(ns.metadata.labels["pod-security.kubernetes.io/enforce"] === "restricted");
  verifyDeny((await get("networkpolicy", "-n", namespace)).items);
  const deploy = await get("deployment", "agent-sandbox-controller", "-n", system);
  const { containers, serviceAccountName } = deploy.spec.template.spec;
  ok(deploy.status.availableReplicas === 1 && deploy.status.updatedReplicas === 1 &&
    serviceAccountName === "agent-sandbox-controller" && containers.length === 1 &&
    containers[0].args.includes("--namespace=" + namespace) &&
    containers[0].args.includes("--leader-election-namespace=" + system));
  const policy = await get("validatingadmissionpolicy", admission);
  const binding = await get("validatingadmissionpolicybinding", admission);
  ok(policy.spec.failurePolicy === "Fail" && !policy.status?.typeChecking?.expressionWarnings?.length &&
    binding.spec.policyName === admission && binding.spec.validationActions.includes("Deny") &&
    binding.spec.matchResources.namespaceSelector.matchLabels["kubernetes.io/metadata.name"] === namespace);
  return ns.metadata.uid;
}

async function list<T>(k: Kubectl, ns: string, kind: string): Promise<T[]> {
  return JSON.parse(await k(["-n", namespace, "get", kind, "-l", selector(ns), "-o", "json"])).items;
}

// Cleanup must run after an interrupt too. Never delete the existing iris-runs
// namespace, its policies, or a Sandbox for which create did not return a UID.
export async function cleanup(k: Kubectl, ns: string, runs: Run[]) {
  const results = await Promise.allSettled(runs.map(async run => {
    const { name } = run.manifest.metadata;
    ok(run.manifest.metadata.labels["iris-probe"] === ns && name.startsWith(ns + "-"));
    const current = await k(["-n", namespace, "get", resource, name, "--ignore-not-found", "-o", "json"]);
    if (!current.trim()) return;
    const { metadata } = JSON.parse(current);
    ok(metadata.uid === run.uid && metadata.labels["iris-probe"] === ns, "Sandbox replaced");
    if (!metadata.deletionTimestamp) await removeSandbox(k, run);
  }));
  if (results.some(r => r.status === "rejected")) throw Error("Sandbox cleanup failed or identity changed");
  await until(async () => !(await list(k, ns, resource)).length && !(await list(k, ns, "pods")).length || undefined);
}

export async function sandboxes(k: Kubectl, signal: AbortSignal) {
  const namespaceUid = await verifyInstallation(k);
  await checkSandboxAccess(k);
  return withControls(k, signal, async (checked, ns, hosts, station) => {
    const { local, ip, lines, controls, inspect } = station;
    for (const policy of peerPolicies(ns)) await local(["create", "-f", "-"], policy);
    const first = { allowed: ip("allowed"), blocked: ip("blocked") };
    const ids = new Set<string>();
    const startupMs: number[] = [];
    for (const expire of [false, true]) {
      const start = Date.now();
      const deadline = new Date(Math.floor(start / 1000) * 1000 + (expire ? 60_000 : 180_000));
      const runs: Run[] = [];
      const run = (args: string[], data?: object) => checked(["-n", namespace, ...args], data);
      const logs = async (name: string) => (await run(["logs", name, "-c", "probe"])).trim().split("\n");
      async function live() {
        const objects = await list<Current>(checked, ns, resource);
        const pods = await list<Child>(checked, ns, "pods");
        ok(objects.length === runs.length && pods.length <= runs.length);
        const peers = runs.map(entry => {
          const name = entry.manifest.metadata.name;
          const current = objects.find(o => o.metadata.name === name);
          ok(current);
          return ready(entry, current, pods.find(p => p.metadata.name === name));
        }).filter(peer => peer !== undefined);
        if (peers.length !== runs.length) return;
        ok(new Set(peers.map(p => p.node)).size === hosts.length &&
          new Set(peers.map(p => p.ip)).size === hosts.length);
        return peers;
      }
      try {
        console.error("Starting " + hosts.length + " Sandboxes with " + (expire ? "automatic expiry" : "explicit cleanup"));
        for (const [i, host] of hosts.entries()) {
          const manifest = sandbox(ns, host, i, first, deadline);
          const created: Current = JSON.parse(await run(["create", "-f", "-", "-o", "json"], manifest));
          const { uid } = created.metadata;
          ok(created.metadata.name === manifest.metadata.name && uid && !ids.has(uid));
          runs.push({ manifest, uid });
          ids.add(uid);
          ready({ manifest, uid }, created);
        }
        const peers = await until(async () => {
          const current = await live();
          if (!current) return;
          const endpoints = JSON.parse(await run(["get", "ciliumendpoints", "-o", "json"])).items;
          for (const p of current) {
            if ((await logs(p.name))[0] !== "ready") return;
            if (!endpoints.some((e: { metadata: { name: string }; status: { state: string } }) =>
              e.metadata.name === p.name && e.status.state === "ready")) return;
          }
          return current;
        }, expire ? 35_000 : 90_000);
        startupMs.push(Date.now() - start);
        for (const p of peers) {
          ok(!ids.has(p.uid));
          ids.add(p.uid);
        }
        const exec = (name: string, command: string[]) => run(["exec", name, "-c", "probe", "--", ...command]);
        await Promise.all(peers.map((p, i) => exec(p.name, checkCommand("127.0.0.1", `run-${i}`))));
        for (let step = 1; step < peers.length; step++) {
          await Promise.all(peers.map((p, i) => exec(p.name, checkCommand(peers[(i + step) % peers.length].ip, "timeout"))));
        }
        for (const p of peers) await local(["exec", "control", "-c", "probe", "--", ...checkCommand(p.ip, "timeout")]);
        await controls();
        await inspect();
        deepStrictEqual(await live(), peers);
        for (const p of peers) deepStrictEqual(await logs(p.name), ["ready", "accepted"]);
        for (const target of ["allowed", "blocked"] as const) {
          deepStrictEqual(await lines(target), ["ready", ...Array(expire ? 3 : 2).fill("accepted")]);
        }
        ok(await verifyInstallation(checked) === namespaceUid);
        console.error("First connections, receiver counts, ingress and cross-Run checks passed");
        if (expire) {
          ok(Date.now() < deadline.getTime());
          await until(async () => {
            const remaining = await list<Current>(checked, ns, resource);
            const children = await list<Child>(checked, ns, "pods");
            for (const o of remaining) ok(runs.some(r => r.uid === o.metadata.uid));
            for (const c of children) ok(peers.some(p => p.uid === c.metadata.uid));
            if (Date.now() < deadline.getTime() - 1000) ok(remaining.length === hosts.length && children.length === hosts.length);
            if (!remaining.length && !children.length) return true;
          }, 95_000);
          console.error("Automatic expiry verified before cleanup");
        }
      } finally {
        await cleanup(k, ns, runs);
      }
    }
    await inspect();
    const n = hosts.length;
    return { startupMs, sandboxStarts: 2 * n, startupDenied: 4 * n, ingressDenied: 2 * n,
      crossRunDenied: 2 * n * (n - 1), controlConnections: 6, explicitDeletes: n, freshReplacements: n, expired: n };
  });
}

if (import.meta.main) await main(sandboxes);
