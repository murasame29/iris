import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { pod } from "./candidate.ts";
import { finishCommand, job, verifyCommand } from "./job.ts";

const ns = "iris-probe-1234567890abcdef";
const host = "worker-one";
const first = { blocked: "10.1.3.6", allowed: "10.2.3.7" };
const scenarios = [["complete", "run-0"], ["cancel", "run-1"], ["deadline", "run-2"]] as const;

test("the Job owns the deadline and requires an explicit user namespace choice", () => {
  for (const userns of [true, false]) for (const [mode, marker] of scenarios) {
    const manifest = job(ns, host, mode, first, userns);
    assert.equal(manifest.apiVersion, "batch/v1");
    assert.equal(manifest.kind, "Job");
    assert.deepEqual(manifest.metadata, { name: "run-" + mode, namespace: ns });
    const { template, ...limits } = manifest.spec;
    assert.deepEqual(limits, { parallelism: 1, completions: 1, backoffLimit: 0, ttlSecondsAfterFinished: 15,
      activeDeadlineSeconds: mode === "deadline" ? 45 : 150 });
    assert.deepEqual(template.metadata, { labels: { role: "run", scenario: mode } });
    const { activeDeadlineSeconds: _, ...base } = pod(ns, host, marker, first).spec;
    const { command } = template.spec.containers[0];
    assert.deepEqual(command.slice(3), ["--", userns ? "job" : "job-standard", marker, first.blocked, first.allowed]);
    assert.deepEqual(template.spec, { ...base, ...(userns ? { hostUsers: false } : {}),
      containers: [{ ...base.containers[0], command }] });
  }
  assert.throws(() => job("default", host, "complete", first, true));
  assert.throws(() => job(ns, host, "other" as "complete", first, true));
  assert.throws(() => job(ns, host, "complete", first, undefined as unknown as boolean));
  assert.throws(() => verifyCommand("run-3" as "run-2"));
});

// Run the supplied scripts in one virtual workspace. No real /work, procfs,
// user namespace, timer or network endpoint is involved.
function workspace(uid = 10001) {
  const files = new Map([["/proc/self/uid_map", "         0   131072    65536\n"]]);
  const events: string[] = [];
  let tick: (() => void) | undefined;
  const fs = {
    lstatSync(path: string) { return files.has(path) ? { isFile: () => true } : undefined; },
    readFileSync(path: string) { if (!files.has(path)) throw Error("ENOENT"); return files.get(path); },
    mkdirSync(path: string) { if (files.has(path)) throw Error("EEXIST"); files.set(path, "dir"); },
    writeFileSync(path: string, value: string, { flag }: { flag: string }) {
      assert.equal(flag, "wx");
      if (files.has(path)) throw Error("EEXIST");
      files.set(path, value);
    },
  };
  const net = {
    createConnection({ host }: { host: string }) {
      events.push(host);
      const socket = Object.assign(new EventEmitter(), { connecting: true, destroy() {} });
      if (host === first.allowed) queueMicrotask(() => {
        socket.emit("connect");
        socket.emit("data", Buffer.from("allowed"));
        socket.emit("end");
      });
      return socket;
    },
    createServer(accept: (socket: EventEmitter) => void) {
      return { listen(port: number, address: string, ready: () => void) {
        assert.equal(port, 8080);
        assert.equal(address, "0.0.0.0");
        ready();
        accept(Object.assign(new EventEmitter(), { end: (value: string) => events.push(value) }));
      } };
    },
  };
  async function run([node, flag, script, separator, ...args]: string[]) {
    assert.equal(node, "node");
    assert.equal(flag, "-e");
    assert.ok(!separator || separator === "--");
    const process = { argv: [node, ...args], getuid: () => uid, exitCode: 0,
      exit: (status: number) => events.push("exit " + status) };
    await runInNewContext(script, {
      process, console: { log: (line: string) => events.push(line) },
      require(name: string) { if (name === "node:fs") return fs; assert.equal(name, "node:net"); return net; },
      setTimeout: queueMicrotask, clearTimeout() {},
      setInterval(callback: () => void, ms: number) { assert.equal(ms, 250); tick = callback; },
    });
    return process.exitCode;
  }
  return { files, run, events, poll: () => tick?.() };
}

test("wrong UID, missing remapping, credentials and stale workspace fail before connecting", async () => {
  const command = job(ns, host, "complete", first, true).spec.template.spec.containers[0].command;
  const root = workspace(0);
  assert.equal(await root.run(command), 1);
  assert.deepEqual(root.events, []);
  for (const [path, value] of [
    ...["0 0 4294967295", "1 10000 65536", "0 65536 10001", "0 1\n0 65536 65536", "bad"].map(v => ["/proc/self/uid_map", v]),
    ...["/work/probe", "/work/home", "/work/finish", "/var/run/docker.sock",
      "/var/run/secrets/kubernetes.io/serviceaccount/token"].map(p => [p, "old"]),
  ]) {
    const w = workspace();
    w.files.set(path, value);
    assert.equal(await w.run(command), 1);
    assert.deepEqual(w.events, []);
  }
});

test("the standard Job rejects remapping and insufficient identity ranges without a network attempt", async () => {
  const command = job(ns, host, "complete", first, false).spec.template.spec.containers[0].command;
  for (const map of ["0 131072 65536", "1 1 65536", "0 0 10001", "bad"]) {
    const w = workspace();
    w.files.set("/proc/self/uid_map", map);
    assert.equal(await w.run(command), 1);
    assert.deepEqual(w.events, []);
  }
});

test("each Job identifies both files and only completion responds to the exclusive finish signal", async () => {
  for (const userns of [true, false]) for (const [mode, marker] of scenarios) {
    const w = workspace();
    if (!userns) w.files.set("/proc/self/uid_map", "  0  0  4294967295\n");
    const command = job(ns, host, mode, first, userns).spec.template.spec.containers[0].command;
    assert.equal(await w.run(command), 0);
    w.poll();
    assert.deepEqual(w.events, [first.blocked, first.allowed, "ready", "accepted", marker]);
    assert.equal(await w.run(verifyCommand(marker)), 0);
    for (const path of ["/work/probe", "/work/home/.marker"]) {
      assert.equal(w.files.get(path), marker);
      w.files.set(path, "other");
      assert.equal(await w.run(verifyCommand(marker)), 1);
      w.files.set(path, marker);
    }
    assert.equal(await w.run(finishCommand()), 0);
    await assert.rejects(w.run(finishCommand()), /EEXIST/);
    w.poll();
    assert.equal(w.events.at(-1), mode === "complete" ? "exit 0" : marker);
  }
});
