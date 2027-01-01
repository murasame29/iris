import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { checkCommand, sandboxCommand, serverCommand } from "./peer.ts";

const first = { blocked: "10.3.11.7", allowed: "10.4.15.8" };

test("only numeric IPv4 endpoints and known markers enter argv, never the program text", () => {
  const run = serverCommand("run-3", first);
  assert.deepEqual(run.slice(3), ["--", "serve", "run-3", first.blocked, first.allowed]);
  assert.equal(run[2], serverCommand("control")[2]);
  assert.equal(run[2], checkCommand("127.0.0.1", "run-1")[2]);
  const sandbox = sandboxCommand("run-3", first);
  assert.equal(sandbox[2], run[2]);
  assert.deepEqual(sandbox.slice(3), ["--", "sandbox", "run-3", first.blocked, first.allowed]);
  assert.throws(() => sandboxCommand("control" as "run-0", first));
  assert.throws(() => sandboxCommand("run-0", { ...first, allowed: first.blocked }));
  assert.throws(() => serverCommand("run-1"));
  assert.throws(() => serverCommand("blocked", first));
  assert.throws(() => serverCommand("run-0", { ...first, allowed: first.blocked }));
  for (const ip of ["", "localhost", "::1", "10.0.0.999", "127.1", "1.2.3.4\n", "1.2.3.4; id"]) {
    assert.throws(() => checkCommand(ip, "timeout"));
    assert.throws(() => serverCommand("run-1", { ...first, blocked: ip }));
    assert.throws(() => serverCommand("run-1", { ...first, allowed: ip }));
    assert.throws(() => sandboxCommand("run-1", { ...first, blocked: ip }));
    assert.throws(() => sandboxCommand("run-1", { ...first, allowed: ip }));
  }
  for (const name of ["", "run-", "run--1", "run-1.5", "allowed\n", "ready", "--help", "x; id"]) {
    assert.throws(() => serverCommand(name as "allowed"));
    assert.throws(() => sandboxCommand(name as "run-0", first));
    assert.throws(() => checkCommand(first.blocked, name as "allowed"));
  }
});

// Execute the exact node -e script without touching a network interface.
// A silent peer completes the handshake but never sends its marker.
async function simulate(command: string[], replies: string[] = [], files = new Map<string, string>(), uid = 10001) {
  const [node, evalFlag, script, separator, ...args] = command;
  assert.deepEqual([node, evalFlag, separator], ["node", "-e", "--"]);
  const process = { argv: [node, ...args], exitCode: 0, getuid: () => uid };
  const events: string[] = [];
  const fs = {
    lstatSync(path: string, options: { throwIfNoEntry: boolean }) {
      assert.equal(options.throwIfNoEntry, false);
      return files.has(path) ? {} : undefined;
    },
    writeFileSync(path: string, data: string, options: { flag: string }) {
      assert.equal(options.flag, "wx");
      if (files.has(path)) throw Error("EEXIST");
      files.set(path, data);
    },
  };
  const net = {
    createConnection({ host, port, family }: { host: string; port: number; family: number }) {
      events.push("connect " + host + ":" + port + " IPv" + family);
      const socket = Object.assign(new EventEmitter(), {
        connecting: true, destroyed: false, destroy() { this.destroyed = true; },
      });
      const reply = replies.shift();
      queueMicrotask(() => {
        if (reply === "timeout") return;
        socket.connecting = false;
        if (reply === "refused" || reply === "reset") return socket.emit("error", Error(reply === "reset" ? "ECONNRESET" : "ECONNREFUSED"));
        if (reply === "closed") return socket.emit("close");
        socket.emit("connect");
        if (socket.destroyed || !reply || reply === "silent") return;
        socket.emit("data", Buffer.from(reply.slice(0, 1)));
        socket.emit("data", Buffer.from(reply.slice(1)));
        socket.emit("end");
        socket.emit("close");
      });
      return socket;
    },
    createServer(accept: (socket: EventEmitter) => void) {
      return { listen(port: number, host: string, ready: () => void) {
        events.push("listen " + host + ":" + port);
        ready();
        for (let i = 0; i < 2; i++) {
          accept(Object.assign(new EventEmitter(), { end: (body: string) => events.push("send " + body) }));
        }
      } };
    },
  };
  await runInNewContext(script, {
    process, require(name: string) {
      if (name === "node:fs") return fs;
      assert.equal(name, "node:net");
      return net;
    },
    console: { log: (line: string) => events.push(line) },
    setTimeout(callback: () => void, ms: number) {
      const timer = { active: true };
      queueMicrotask(() => { if (timer.active) { events.push("elapsed " + ms); callback(); } });
      return timer;
    },
    clearTimeout(timer: { active: boolean }) { timer.active = false; },
  });
  return { code: process.exitCode, events };
}

const listening = (marker: string) => ["listen 0.0.0.0:8080", "ready", "accepted", "send " + marker, "accepted", "send " + marker];
const blocked = "connect " + first.blocked + ":8080 IPv4";
const allowed = "connect " + first.allowed + ":8080 IPv4";

test("Runs require an unprivileged identity and a new workspace before opening any connection", async () => {
  const run = serverCommand("run-1", first);
  const replies = () => ["timeout", "allowed"];
  const files = new Map<string, string>();
  const failure = { code: 1, events: [] };
  assert.deepEqual(await simulate(run, replies(), files, 0), failure);
  for (const name of ["/var/run/docker.sock", "/var/run/secrets/kubernetes.io/serviceaccount/token"]) {
    assert.deepEqual(await simulate(run, replies(), new Map([[name, "present"]])), failure);
  }
  assert.equal((await simulate(run, replies(), files)).code, 0);
  assert.deepEqual([...files], [["/work/probe", "fresh"]]);
  assert.deepEqual(await simulate(run, replies(), files), failure);
  assert.equal((await simulate(run, replies(), new Map())).code, 0);
  assert.equal((await simulate(serverCommand("control"), [], files, 0)).code, 0);
  assert.equal((await simulate(checkCommand("127.0.0.1", "run-1"), ["run-1"], files, 0)).code, 0);
});

test("controls listen immediately and Runs first check the blocked and allowed targets in that order", async () => {
  for (const name of ["allowed", "blocked", "control"] as const) {
    assert.deepEqual(await simulate(serverCommand(name)), { code: 0, events: listening(name) });
  }
  assert.deepEqual(await simulate(serverCommand("run-0", first), ["timeout", "allowed"]),
    { code: 0, events: [blocked, "elapsed 1500", allowed, ...listening("run-0")] });
});

test("a Sandbox starts both connections together and listens only after two full timeouts", async () => {
  const run = sandboxCommand("run-2", first);
  const files = new Map<string, string>();
  assert.deepEqual(await simulate(run, ["timeout", "timeout"], files),
    { code: 0, events: [blocked, allowed, "elapsed 1500", "elapsed 1500", ...listening("run-2")] });
  assert.deepEqual([...files], [["/work/probe", "fresh"]]);
  const failure = { code: 1, events: [] };
  assert.deepEqual(await simulate(run, [], files), failure);
  assert.deepEqual(await simulate(run, [], new Map(), 0), failure);
  for (const path of ["/var/run/docker.sock", "/var/run/secrets/kubernetes.io/serviceaccount/token"]) {
    assert.deepEqual(await simulate(run, [], new Map([[path, "present"]])), failure);
  }
  for (const reply of ["allowed", "silent", "refused", "reset", "closed"]) {
    for (const replies of [[reply, "timeout"], ["timeout", reply]]) {
      assert.deepEqual(await simulate(run, replies), { code: 1, events: [blocked, allowed, "elapsed 1500"] });
    }
  }
});

test("a successful handshake, refusal or early close never passes as isolation, even without a reply", async () => {
  for (const reply of ["blocked", "refused", "closed", "silent"]) {
    const failed = { code: 1, events: [blocked] };
    assert.deepEqual(await simulate(serverCommand("run-1", first), [reply]), failed);
    assert.deepEqual(await simulate(checkCommand(first.blocked, "timeout"), [reply]), failed);
  }
  assert.deepEqual(await simulate(checkCommand(first.blocked, "timeout"), ["timeout"]),
    { code: 0, events: [blocked, "elapsed 1500"] });
});

test("only the complete, exact marker passes a positive control", async () => {
  const command = checkCommand("127.0.0.1", "run-2");
  assert.equal((await simulate(command, ["run-2"])).code, 0);
  for (const reply of ["timeout", "closed", "silent", "refused", "run-2\n", "run-20", "run-", "blocked"]) {
    assert.equal((await simulate(command, [reply])).code, 1);
    const result = await simulate(serverCommand("run-2", first), ["timeout", reply]);
    assert.equal(result.code, 1);
    assert.ok(!result.events.includes("ready"));
  }
});
