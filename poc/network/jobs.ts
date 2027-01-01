import { deepStrictEqual, ok } from "node:assert";
import { type LivePod, scope, verifyPod } from "./candidate.ts";
import { type Kubectl, main, until, withControls } from "./cluster.ts";
import { finishCommand, job, verifyCommand } from "./job.ts";
import { checkCommand } from "./peer.ts";

const scenarios = ["complete", "cancel", "deadline"] as const;
const markers = ["run-0", "run-1", "run-2"] as const;
type Scenario = typeof scenarios[number];
type Run = { mode: Scenario; uid: string; manifest: ReturnType<typeof job> };
type OwnedPod = LivePod & { metadata: { ownerReferences: { kind: string; uid: string; controller: boolean }[] } };
type Finished = { metadata: { uid: string }; status?: {
  conditions?: { type: string; status: string; reason?: string }[];
  succeeded?: number; failed?: number;
} };

type Current = Finished & {
  metadata: { name: string; namespace: string; deletionTimestamp?: string };
  spec: Pick<Run["manifest"]["spec"], "activeDeadlineSeconds" | "ttlSecondsAfterFinished" | "parallelism" | "completions" | "backoffLimit"> & { suspend?: boolean };
  status?: { active?: number };
};

export function verifyJob(run: Run, current: Current, requireActive = false) {
  const { metadata, spec, status } = current;
  ok(metadata.uid === run.uid && metadata.name === run.manifest.metadata.name &&
    metadata.namespace === run.manifest.metadata.namespace && !metadata.deletionTimestamp && !spec.suspend);
  for (const key of ["activeDeadlineSeconds", "ttlSecondsAfterFinished", "parallelism", "completions", "backoffLimit"] as const) {
    ok(spec[key] === run.manifest.spec[key]);
  }
  if (requireActive) ok(status?.active === 1 && !status.succeeded && !status.failed &&
    !status.conditions?.some(c => c.status === "True"));
}

export function ownedPod(run: Run, pods: OwnedPod[]) {
  const { template } = run.manifest.spec;
  const match = pods.filter(p => p.metadata.labels.scenario === run.mode);
  if (!match.length) return;
  ok(match.length === 1);
  const live = match[0];
  const { name, namespace, ownerReferences } = live.metadata;
  ok(namespace === run.manifest.metadata.namespace && name.startsWith(run.manifest.metadata.name + "-"));
  ok(ownerReferences.some(r => r.controller && r.kind === "Job" && r.uid === run.uid));
  if (["Failed", "Succeeded"].includes(live.status.phase)) throw Error("Job exited before checks");
  if (!live.status.containerStatuses?.[0]?.ready) return;
  const state = verifyPod({ metadata: { name, namespace, labels: template.metadata.labels }, spec: template.spec }, live);
  return { ...state, name };
}

export function outcome(run: Run, current: Finished) {
  ok(current.metadata.uid === run.uid && run.mode !== "cancel");
  const status = current.status;
  const terminal = status?.conditions?.filter(c => ["Complete", "Failed"].includes(c.type) && c.status === "True") ?? [];
  if (!terminal.length) return;
  ok(terminal.length === 1);
  const condition = terminal[0];
  if (run.mode === "complete") {
    ok(condition.type === "Complete" && status?.succeeded === 1 && !status.failed);
    return "Complete";
  }
  ok(condition.type === "Failed" && condition.reason === "DeadlineExceeded" && !status?.succeeded);
  return "DeadlineExceeded";
}

export async function cancel(k: Kubectl, ns: string, uid: string) {
  ok(scope.test(ns) && /^[0-9a-f-]{36}$/.test(uid));
  await k(["delete", "--raw", "/apis/batch/v1/namespaces/" + ns + "/jobs/run-cancel", "-f", "-"],
    { apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid }, propagationPolicy: "Foreground" });
}

export async function jobs(k: Kubectl, signal: AbortSignal, userns: boolean) {
  return withControls(k, signal, async (checked, ns, hosts, station) => {
    const { local, ip, lines, controls, inspect } = station;
    const first = { allowed: ip("allowed"), blocked: ip("blocked") };
    const start = performance.now();
    const elapsed = (since: number) => Math.round(performance.now() - since);
    const runs: Run[] = [];
    console.error(userns ? "Requesting UID remapping for three Jobs" : "Starting three Jobs with the default UID mapping");
    for (const [i, mode] of scenarios.entries()) {
      const manifest = job(ns, hosts[i % hosts.length], mode, first, userns);
      const created = JSON.parse(await local(["create", "-f", "-", "-o", "json"], manifest));
      const { name, uid } = created.metadata;
      ok(name === manifest.metadata.name && uid && !runs.some(run => run.uid === uid));
      const run = { mode, manifest, uid };
      verifyJob(run, created);
      runs.push(run);
    }
    const logs = async (name: string) => (await local(["logs", name, "-c", "probe"])).trim().split("\n");
    const exec = (name: string, command: string[]) => local(["exec", name, "-c", "probe", "--", ...command]);
    async function running() {
      const pods = JSON.parse(await local(["get", "pods", "-l", "role=run", "-o", "json"])).items;
      const peers = runs.map(run => ownedPod(run, pods)).filter(peer => peer !== undefined);
      if (peers.length !== runs.length) return;
      ok(pods.length === runs.length && new Set(peers.map(p => p.ip)).size === runs.length);
      return peers;
    }
    const peers = await until(async () => {
      const ready = await running();
      if (!ready) {
        const warnings = JSON.parse(await local(["get", "events", "--field-selector=type=Warning", "-o", "json"])).items;
        if (warnings.some((event: { reason: string }) => event.reason === "FailedCreatePodSandBox")) {
          throw Error("FailedCreatePodSandBox. Check the runtime and node namespace limits.");
        }
        return;
      }
      if ((await Promise.all(ready.map(p => logs(p.name)))).every(list => list[0] === "ready")) return ready;
    }, 35_000);
    const startupMs = elapsed(start);
    console.error("Checking user mappings, individual workspaces and network boundaries");
    for (const [i, peer] of peers.entries()) {
      await exec(peer.name, verifyCommand(markers[i]));
      await exec(peer.name, checkCommand("127.0.0.1", markers[i]));
    }
    // One command per Run at a time. Check both directions of every pair.
    for (const step of [1, 2]) await Promise.all(peers.map((peer, i) =>
      exec(peer.name, checkCommand(peers[(i + step) % peers.length].ip, "timeout"))));
    for (const peer of peers) await exec("control", checkCommand(peer.ip, "timeout"));
    await controls();
    deepStrictEqual(await running(), peers);
    for (const peer of peers) deepStrictEqual(await logs(peer.name), ["ready", "accepted"]);
    deepStrictEqual(await lines("blocked"), ["ready", "accepted", "accepted"]);
    deepStrictEqual(await lines("allowed"), ["ready", ...Array(5).fill("accepted")]);

    console.error("Checking completion, foreground cancellation and the Job deadline");
    const finish = performance.now();
    await exec(peers[0].name, finishCommand());
    verifyJob(runs[1], JSON.parse(await local(["get", "job", "run-cancel", "-o", "json"])), true);
    const live = JSON.parse(await local(["get", "pod", peers[1].name, "-o", "json"]));
    deepStrictEqual(ownedPod(runs[1], [live]), peers[1]);
    const cancellation = performance.now();
    await cancel(checked, ns, runs[1].uid);
    const results: Record<string, number> = { startupMs };
    const completed = new Set<Scenario>();
    const collected = new Set<Scenario>();
    await until(async () => {
      const objects = JSON.parse(await local(["get", "jobs,pods", "-o", "json"])).items;
      for (const [i, run] of runs.entries()) {
        const { mode, manifest } = run;
        const current = objects.find((v: { kind: string; metadata: { name: string } }) =>
          v.kind === "Job" && v.metadata.name === manifest.metadata.name);
        const child = objects.find((v: OwnedPod & { kind: string }) =>
          v.kind === "Pod" && v.metadata.labels.scenario === mode);
        if (child) ok(child.metadata.uid === peers[i].uid);
        if (current) ok(current.metadata.uid === run.uid);
        if (mode !== "cancel" && !completed.has(mode)) {
          if (!current) throw Error("Job disappeared before confirming terminal condition");
          if (outcome(run, current)) {
            completed.add(mode);
            results[mode + "Ms"] = elapsed(mode === "complete" ? finish : start);
          }
        }
        if (!current && !child && !collected.has(mode)) {
          collected.add(mode);
          results[mode + "CollectedMs"] = elapsed(mode === "cancel" ? cancellation : mode === "complete" ? finish : start);
        }
      }
      if (completed.size === 2 && collected.size === 3) return true;
    }, 95_000);
    deepStrictEqual(JSON.parse(await local(["get", "jobs", "-o", "json"])).items, []);
    await inspect();
    console.error("No Jobs or Run Pods remain before namespace cleanup");
    return { remappedUsers: userns ? peers.length : 0, crossRunDenied: 6, ingressDenied: 3, ...results };
  });
}

if (import.meta.main) {
  const userns = process.argv[2] === "--userns";
  await main((k, signal) => jobs(k, signal, userns), process.argv.slice(userns ? 3 : 2));
}
