import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createApp, type Options } from "./app.ts";
import type { Run } from "../../packages/tasks/store.ts";

const path = "/tasks/task/runs/run";
const url = path + "/events";
const sha = "a".repeat(40);
const queued = 'data: {"state":"queued","attempt":null,"sha":null}\n\n';

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const data: Run = { ownerId: "A", taskId: "task", runId: "run", baseSha: sha, state: "queued", attempt: null, sha: null };
  const access = { actor: "A", allowed: true, reads: 0, auth: 0, checks: 0 };
  const unused = async (): Promise<never> => { throw new Error("unexpected"); };
  const store: Options["store"] = {
    createTask: unused, getTask: unused, createRun: unused, cancel: unused,
    async getRun() { access.reads++; return { ...data, logs: "private", token: "private" }; },
  };
  const app = createApp({
    ownerId: "A", store,
    async authenticate() { access.auth++; return access.actor; },
    async authorize(check) { access.checks++; return check.operation === "getRun" && access.allowed; },
  });

  async function connect(signal?: AbortSignal) {
    const response = await app.request(url, { signal });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
    const reader = response.body!.getReader();
    t.after(() => reader.cancel());
    return reader;
  }
  async function tick(ms = 5_000) {
    await setImmediate();
    t.mock.timers.tick(ms);
    await setImmediate();
  }
  return { app, store, data, access, connect, tick };
}

async function frame(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const { value, done } = await reader.read();
  return done ? undefined : new TextDecoder().decode(value);
}

test("SSE sends only changed, validated metadata and closes at a terminal state", async t => {
  const { app, connect, data, access, tick } = setup(t);
  const client = await connect();
  assert.equal(await frame(client), queued);
  const next = frame(client);
  await tick(4_999);
  assert.equal(access.reads, 1);
  await tick(1);
  assert.equal(access.reads, 2);
  Object.assign(data, { state: "succeeded", attempt: 1, sha });
  await tick();
  assert.equal(await next, 'id: terminal\ndata: {"state":"succeeded","attempt":1,"sha":"' + sha + '"}\n\n');
  assert.equal(await frame(client), undefined);
  assert.equal((await app.request(url, { headers: { "Last-Event-ID": "terminal" } })).status, 204);
  await tick(60_000);
  assert.equal(access.reads, 3);
  assert.equal(access.auth, access.checks);
});

test("SSE refuses other identities, foreign rows and malformed snapshots without returning a body", async t => {
  const { app, data, access } = setup(t);
  async function denied() {
    const res = await app.request(url);
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(await res.text(), "");
  }
  access.actor = "B";
  await denied();
  assert.equal(access.checks, 0);
  access.actor = "A";
  access.allowed = false;
  await denied();
  assert.equal(access.reads, 0);
  access.allowed = true;
  data.ownerId = "B";
  await denied();
  data.ownerId = "A";
  data.sha = "private";
  await denied();
});

test("SSE stops on session or permission loss and reconnects only with fresh approval", async t => {
  const { app, connect, access, tick } = setup(t);
  for (const loss of [{ actor: "B" }, { allowed: false }]) {
    const client = await connect();
    assert.equal(await frame(client), queued);
    const next = frame(client);
    const reads = access.reads;
    Object.assign(access, loss);
    await tick();
    assert.equal(await next, undefined);
    assert.equal((await app.request(url, { headers: { "Last-Event-ID": "123" } })).status, 204);
    assert.equal(access.reads, reads);
    Object.assign(access, { actor: "A", allowed: true });
  }
});

test("revocation during a store read prevents delivery, including the first frame", async t => {
  const { connect, store, access, tick, data } = setup(t);
  const unread = await connect();
  access.allowed = false;
  assert.equal(await frame(unread), undefined);
  access.allowed = true;
  const client = await connect();
  assert.equal(await frame(client), queued);
  store.getRun = async () => { access.allowed = false; return { ...data, state: "cancelled" }; };
  const next = frame(client);
  await tick();
  assert.equal(await next, undefined);
});

test("a denied Run GET closes idle and in-flight streams immediately", async t => {
  const { connect, app, store, access, tick, data } = setup(t);
  const idle = await connect(), busy = await connect();
  await Promise.all([frame(idle), frame(busy)]);
  const gate = Promise.withResolvers<Run>();
  store.getRun = () => gate.promise;
  const next = frame(busy);
  await tick();
  access.allowed = false;
  assert.equal((await app.request(path)).status, 403);
  assert.equal(await frame(idle), undefined);
  assert.equal(await next, undefined);
  gate.resolve({ ...data, state: "failed" });
});

test("reader cancellation and request abort release the wait and the connection slot", async t => {
  const { connect, tick, access } = setup(t);
  for (let i = 0; i < 6; i++) {
    const abort = new AbortController();
    const reader = await connect(abort.signal);
    await frame(reader);
    const next = frame(reader);
    await setImmediate();
    if (i % 2) await reader.cancel();
    else abort.abort();
    assert.equal(await next, undefined);
  }
  await tick(60_000);
  assert.equal(access.reads, 6);
});

test("clients cannot select a polling interval or exceed the stream count and lifetime limits", async t => {
  const { app, access, connect, tick } = setup(t);
  assert.equal((await app.request(url + "?interval=1")).status, 400);
  assert.equal((await app.request(url, { method: "HEAD" })).status, 405);
  const clients = await Promise.all(Array.from({ length: 4 }, () => connect()));
  assert.equal((await app.request(url)).status, 429);
  assert.equal(access.reads, 4);
  await tick(60_000);
  for (const client of clients) assert.equal(await frame(client), undefined);
  await (await connect()).cancel();
});

test("the deadline covers a stalled first lookup and late exceptions are not disclosed", async t => {
  const { app, store, tick } = setup(t);
  const gate = Promise.withResolvers<Run>();
  store.getRun = () => gate.promise;
  const pending = app.request(url);
  await tick(60_000);
  assert.equal((await pending).status, 204);
  gate.reject(new Error("private"));
  await setImmediate();
});

test("an aborted initial login cannot trigger a late authorization or a store read", async t => {
  const { store, access } = setup(t);
  const start = Promise.withResolvers<AbortSignal>();
  const gate = Promise.withResolvers<string>();
  const app = createApp({
    ownerId: "A", store,
    async authenticate(request) { start.resolve(request.signal); return gate.promise; },
    async authorize() { access.checks++; return true; },
  });
  const abort = new AbortController();
  const pending = app.request(url, { signal: abort.signal });
  const signal = await start.promise;
  abort.abort();
  assert.equal((await pending).status, 204);
  assert.ok(signal.aborted);
  gate.resolve("A");
  await setImmediate();
  assert.equal(access.checks, 0);
  assert.equal(access.reads, 0);
});
