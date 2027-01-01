// Fixed network fixture only. No HTTP listener, real identity, model, Git input or user code.
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createApp } from "../../apps/api/app.ts";
import { execute, type Adapter } from "../../apps/controller/run.ts";
import { taskStore } from "../../packages/tasks/store.ts";
import { withTestDatabase } from "../../packages/tasks/test-database.ts";
import { main, until, withControls, type Kubectl } from "../network/cluster.ts";
import { namespace, resource, sandbox, peerPolicies, ready, type Run } from "../network/sandbox.ts";
import { checkSandboxAccess } from "../network/sandbox-access.ts";
import { cleanup, verifyInstallation } from "../network/sandboxes.ts";

const sha = "9f0ca5e58f04ec765c0dba574806e34e365fafe5";
const ownerId = "fixture-owner";

async function managed(k: Kubectl, stop: AbortSignal) {
  return withTestDatabase(async (pool, connect) => {
    const namespaceUid = await verifyInstallation(k);
    await checkSandboxAccess(k);
    const store = taskStore(pool);
    let permitted = true;
    const canAccess = (owner: string) => owner === ownerId && permitted;
    const app = createApp({
      ownerId, store, authenticate: async () => ownerId,
      authorize: async check => canAccess(check.ownerId) && (check.operation !== "createRun" || check.baseSha === sha),
    });
    const post = async (path: string, body: object, status: number) => {
      const response = await app.request(path, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(body) });
      equal(response.status, status);
    };

    return withControls(k, stop, async (checked, ns, hosts, station) => {
      for (const policy of peerPolicies(ns)) await station.local(["create", "-f", "-"], policy);
      const first = { blocked: station.ip("blocked"), allowed: station.ip("allowed") };
      const path = "/tasks/" + ns + "/runs";
      await post("/tasks", { taskId: ns }, 201);
      const creations = new Set<string>();
      const results = [];
      for (const [index, mode] of ["succeeded", "cancelled", "revoked"].entries()) {
        const runId = ns + "-" + index;
        const request = { ownerId, taskId: ns, runId, attempt: 0, sha };
        await post(path, { runId, baseSha: sha }, 201);
        await post(path, { runId, baseSha: sha }, 409);
        const deadline = Math.floor(Date.now() / 1000) * 1000 + 120_000;
        const manifest = sandbox(ns, hosts[index % hosts.length], index, first, new Date(deadline));
        const name = manifest.metadata.name;
        const local = (args: string[], data?: object) => checked(["-n", namespace, ...args], data);
        const created: Run[] = [];
        let started = false, removed = false, cancelledByApi = false;
        let revokedStream: Promise<boolean> | undefined;
        const adapter: Adapter = {
          async create(attempt, limit, signal) {
            deepStrictEqual(attempt, request);
            equal(limit, deadline);
            signal.throwIfAborted();
            const { metadata } = JSON.parse(await local(["create", "-f", "-", "-o", "json"], manifest));
            ok(metadata.uid && metadata.name === name);
            created.push({ manifest, uid: metadata.uid });
            creations.add(metadata.uid);
            return metadata.uid;
          },
          async execute(_attempt, uid, signal) {
            equal(created[0].uid, uid);
            const current = await until(async () => {
              signal.throwIfAborted();
              const obj = JSON.parse(await local(["get", resource, name, "-o", "json"]));
              const pod = await local(["get", "pod", name, "--ignore-not-found", "-o", "json"]);
              if (!pod.trim()) return;
              const peer = ready(created[0], obj, JSON.parse(pod));
              if (!peer || (await local(["logs", name, "-c", "probe"])).trim() !== "ready") return;
              return peer;
            }, 60_000);
            ok(current.uid);
            signal.throwIfAborted();
            started = true;
            if (mode === "revoked") {
              const stream = await app.request(path + "/" + runId + "/events");
              equal(stream.status, 200);
              const reader = stream.body!.getReader();
              const initial = await reader.read();
              equal(new TextDecoder().decode(initial.value), 'data: ' + JSON.stringify({ state: "running", attempt: 0, sha }) + "\n\n");
              permitted = false;
              revokedStream = Promise.race([
                reader.read().then(chunk => chunk.done === true && !chunk.value, () => false),
                delay(8_000, false, { ref: false }),
              ]);
              await delay(12_000, undefined, { signal });
              throw Error("Controller missed the simulated revocation");
            }
            if (mode === "cancelled") {
              await post(path + "/" + runId + "/cancel", {}, 204);
              cancelledByApi = true;
              await delay(8_000, undefined, { signal });
              throw Error("Controller did not notice cancellation");
            }
            return true;
          },
          async remove(_attempt, uid) {
            equal(uid, created[0].uid);
            await cleanup(k, ns, created);
            removed = true;
          },
        };
        const workers = connect();
        try {
          const dispatch = () => execute(request, { store: taskStore(workers), sandbox: adapter,
            authorize: async a => canAccess(a.ownerId) && a.sha === sha, deadline, signal: stop });
          const outcomes = await Promise.all([dispatch(), dispatch()]);
          deepStrictEqual(outcomes.sort(), [mode === "revoked" ? "cancelled" : mode, "not_claimed"].sort());
          ok(started && removed && created.length === 1 && cancelledByApi === (mode === "cancelled"));
        } finally {
          await workers.end();
          if (!removed) await cleanup(k, ns, created);
        }
        // A separate GET denial also closes streams. Check the stream's own poll first.
        if (mode === "revoked") ok(revokedStream && await revokedStream);
        const response = await app.request(path + "/" + runId);
        const stream = await app.request(path + "/" + runId + "/events");
        if (mode === "revoked") {
          equal(response.status, 403);
          equal(stream.status, 204);
          equal((await store.getRun(request))?.state, "cancelled");
        } else {
          equal(response.status, 200);
          deepStrictEqual(await response.json(), { taskId: ns, runId, baseSha: sha, state: mode, attempt: 0, sha });
          equal(stream.status, 200);
          const data = (await stream.text()).split("\n").filter(line => line.startsWith("data: "));
          deepStrictEqual(data, ["data: " + JSON.stringify({ state: mode, attempt: 0, sha })]);
        }
        const reopened = connect();
        try { equal(await taskStore(reopened).claim(request), false); } finally { await reopened.end(); }
        results.push(mode);
        console.error("Managed Run verified: " + mode);
      }
      await station.controls();
      await station.inspect();
      for (const target of ["allowed", "blocked"] as const) {
        deepStrictEqual(await station.lines(target), ["ready", "accepted", "accepted"]);
      }
      equal(await verifyInstallation(checked), namespaceUid);
      equal(creations.size, 3);
      return { results, starts: creations.size, duplicateClaimsRejected: 2 * results.length };
    });
  });
}

if (import.meta.main) await main(managed);
