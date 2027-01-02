import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { CleanupError } from "../../poc/ci/isolated.ts";
import { addPath, functional, type Flowers } from "../../poc/flowers/runtime.ts";
import { localFlowers, remoteFlowers } from "./adapter.ts";

const signal = new AbortController().signal;
const deadline = () => Date.now() + 240_000;
const name = "murasame29/iris", file = "docs/help.md";
const source = "old\n", candidate = "new\n", sha = "a".repeat(40);

function setup(names = [name]) {
  const created: string[] = [], removed: string[] = [], calls: string[] = [];
  const runtime: Flowers = {
    async prepare() {},
    async create() { const id = randomUUID(); created.push(id); return id; },
    async edit(_id, _path, _source, replacement) { calls.push("edit"); return replacement; },
    async check(runId, stage, sha, repo, path) {
      calls.push(stage);
      const tests = functional(repo, path) ? 4 : 2;
      const passed = stage === "baseline" ? 2 : tests;
      return { runId, sha, status: tests === passed ? "passed" : "failed", tests, passed, exit: 0, log: [] };
    },
    async remove(id) { removed.push(id); },
  };
  const local = localFlowers(runtime, names);
  const remote = remoteFlowers(local.handle);
  return { runtime, local, remote, created, removed, calls };
}

test("the adapter carries only a typed edit and pinned checks, including the nested baseline", async () => {
  const { local, remote, created, removed, calls } = setup([name, "lab/other"]);
  await remote.prepare(signal);
  const editor = await remote.create("edit", deadline(), signal);
  const baseline = await remote.create("baseline", deadline(), signal);
  assert.deepEqual(await remote.check(baseline, "baseline", sha, name, addPath, source, signal), {
    runId: baseline, sha, status: "failed", tests: 4, passed: 2, exit: 0, log: [],
  });
  await remote.remove(baseline);
  assert.equal(await remote.edit(editor, file, source, candidate, signal), candidate);
  await remote.remove(editor);
  const checked = await remote.create("check", deadline(), signal);
  assert.equal((await remote.check(checked, "check", sha, "lab/other", addPath, candidate, signal)).tests, 2);
  await Promise.all([remote.remove(checked), remote.remove(checked)]);
  await local.close();
  assert.equal(created.length, 3);
  assert.deepEqual(removed, [baseline, editor, checked]);
  assert.deepEqual(calls, ["baseline", "edit", "check"]);
  await assert.rejects(remote.prepare(signal));
});

test("foreign UIDs, arbitrary fields, unlisted repositories and malformed or replayed operations never run", async () => {
  for (const names of [[], ["../file"], ["https://github.com/lab/a"], ["owner/.."], [name, name.toUpperCase()]]) {
    assert.throws(() => setup(names));
  }
  const names = [name];
  const { local, remote, created, removed, calls } = setup(names);
  names.push("lab/other");
  const other = setup();
  const send = (method: string, body: unknown) => local.handle("sandbox." + method, body, signal);
  const create = { stage: "edit", deadline: deadline() };
  await assert.rejects(send("create", create));
  await remote.prepare(signal);
  await other.remote.prepare(signal);
  await assert.rejects(send("exec", { command: "no" }));
  for (const change of [{ stage: "other" }, { cmd: "no" }, { deadline: 1 }, { deadline: Date.now() + 300_000 },
    { deadline: 1.5 }, { deadline: "1" }, { stage: null }]) await assert.rejects(send("create", { ...create, ...change }));
  assert.equal(created.length, 0);
  const uid = await remote.create("edit", deadline(), signal);
  await assert.rejects(other.remote.remove(uid), CleanupError);
  await assert.rejects(other.remote.edit(uid, file, source, candidate, signal));
  await assert.rejects(send("remove", { uid, force: true }));
  await assert.rejects(send("remove", { uid: "../bad" }));
  const edit = { uid, path: file, source, candidate };
  for (const change of [{ command: [] }, { path: "../../evil.js" }, { path: "/etc/file.js" }, { path: ".git/config" },
    { path: "docs/password.md" }, { path: "a".repeat(240) + ".js" }, { candidate: source }, { source: "\0" },
    { candidate: "猫".repeat(11000) }, { source: "ghp_" + "a".repeat(32) }, { candidate: "\ud800" }]) {
    await assert.rejects(send("edit", { ...edit, ...change }));
  }
  const check = { uid: await remote.create("check", deadline(), signal), path: file, stage: "check", sha, name, source };
  for (const change of [{ uid }, { uid: randomUUID() }, { name: "lab/other" }, { stage: "baseline" },
    { name: name.toUpperCase(), path: addPath }, { sha: "0".repeat(40) }, { sha: "main" }, { source: null },
    { path: "scripts/run.sh" }, { options: {} }]) await assert.rejects(send("check", { ...check, ...change }));
  assert.deepEqual(calls, []);
  assert.deepEqual(removed, []);
  const edits = await Promise.allSettled([send("edit", edit), send("edit", edit)]);
  assert.equal(edits.filter(r => r.status === "fulfilled").length, 1);
  await send("check", check);
  await assert.rejects(send("check", check));
  assert.deepEqual(calls, ["edit", "check"]);
  await Promise.all([local.close(), other.local.close()]);
  assert.deepEqual(removed, created);
});

for (const cause of ["controller", "rpc", "disconnect"] as const) {
  test("a late Sandbox creation is drained and removed on " + cause + " cancellation", async () => {
    const { runtime, remote, local, removed } = setup();
    await remote.prepare(signal);
    const started = Promise.withResolvers<AbortSignal>();
    const late = Promise.withResolvers<string>();
    runtime.create = async (_stage, _deadline, until) => { started.resolve(until); return late.promise; };
    const stop = new AbortController();
    const creating = cause === "rpc" ?
      local.handle("sandbox.create", { stage: "edit", deadline: deadline() }, stop.signal) :
      remote.create("edit", deadline(), stop.signal);
    const until = await started.promise;
    const closing = cause === "disconnect" ? local.close() : undefined;
    stop.abort();
    assert.equal(until.aborted, cause !== "controller");
    const id = randomUUID();
    late.resolve(id);
    await assert.rejects(creating);
    await closing;
    assert.deepEqual(removed, [id]);
    await local.close();
    assert.deepEqual(removed, [id]);
  });
}

test("disconnect drains in-flight work before deleting every owned lease, including a cancelled remove", async () => {
  const { runtime, remote, local, removed } = setup();
  await remote.prepare(signal);
  const editor = await remote.create("edit", deadline(), signal);
  const baseline = await remote.create("baseline", deadline(), signal);
  const started = Promise.withResolvers<AbortSignal>(), done = Promise.withResolvers<string>();
  runtime.edit = async (_id, _path, _source, _candidate, until) => { started.resolve(until); return done.promise; };
  const editing = remote.edit(editor, file, source, candidate, signal);
  const until = await started.promise;
  const removal = local.handle("sandbox.remove", { uid: editor }, AbortSignal.abort());
  const closing = local.close();
  assert.equal(until.aborted, true);
  await setImmediate();
  assert.deepEqual(removed, []);
  done.resolve(candidate);
  await assert.rejects(editing);
  await Promise.all([removal, closing, local.close()]);
  assert.deepEqual(removed, [editor, baseline]);
});

test("failed removal can be retried, and close reports every unconfirmed cleanup after draining the rest", async () => {
  const { runtime, remote, local, removed } = setup();
  await remote.prepare(signal);
  const editor = await remote.create("edit", deadline(), signal);
  const baseline = await remote.create("baseline", deadline(), signal);
  runtime.remove = async id => { removed.push(id); if (id === editor) throw Error("private diagnostics"); };
  await assert.rejects(remote.remove(editor), CleanupError);
  await assert.rejects(local.close(), CleanupError);
  await assert.rejects(local.close(), CleanupError);
  assert.deepEqual(removed, [editor, editor, baseline]);
});

test("creation with unknown cleanup and failed RPC replies are never considered recovered", async () => {
  const { runtime, remote, local } = setup();
  await remote.prepare(signal);
  runtime.create = async () => { throw new CleanupError("private diagnostics"); };
  await assert.rejects(remote.create("check", deadline(), signal), CleanupError);
  await assert.rejects(local.close(), CleanupError);
  for (const result of [undefined, "not-a-uid", {}, false]) {
    const broken = remoteFlowers(async () => result);
    await assert.rejects(broken.create("edit", deadline(), signal), CleanupError);
    await assert.rejects(broken.remove(randomUUID()), CleanupError);
  }
  const disconnected = remoteFlowers(async () => { throw Error("disconnected"); });
  await assert.rejects(disconnected.create("edit", deadline(), signal), CleanupError);
  await assert.rejects(disconnected.remove(randomUUID()), CleanupError);
});

test("mismatched edits, stale reports and untrusted worker diagnostics cannot cross the adapter", async () => {
  const id = randomUUID();
  const result = { runId: id, sha, tests: 2, passed: 2, status: "passed", exit: 0, log: [] };
  for (const change of [{ sha: "b".repeat(40) }, { runId: randomUUID() }, { tests: 4 }, { passed: 0 },
    { exit: 1 }, { status: "skipped" }, { log: ["private"] }, { stderr: "private" }]) {
    const broken = remoteFlowers(async () => ({ ...result, ...change }));
    await assert.rejects(broken.check(id, "check", sha, name, file, source, signal));
  }
  const { runtime, local, remote, removed } = setup();
  await remote.prepare(signal);
  const editor = await remote.create("edit", deadline(), signal);
  runtime.edit = async () => "private";
  await assert.rejects(remote.edit(editor, file, source, candidate, signal), /^Error: Invalid or interrupted Sandbox operation$/);
  assert.deepEqual(removed, [editor]);
  await local.close();
});

test("an idle lease expires even if the reply was lost", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { local, remote, removed } = setup();
  await remote.prepare(signal);
  const id = await remote.create("check", Date.now() + 10_000, signal);
  t.mock.timers.tick(10_000);
  await setImmediate();
  assert.deepEqual(removed, [id]);
  await local.close();
});
