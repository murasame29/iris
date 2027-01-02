import assert from "node:assert/strict";
import { duplexPair, PassThrough, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { peer, type Handler } from "./peer.ts";

const timeout = { timeout: 5000 };
const signal = new AbortController().signal;
const line = (value: unknown) => JSON.stringify(value) + "\n";
const unavailable = /^Error: RPC unavailable$/;
const echo: Handler = async (_method, body) => body;

function raw(t: TestContext, handle: Handler = echo) {
  const input = new PassThrough(), sent: string[] = [];
  const output = new Writable({ write(chunk, _encoding, done) { sent.push(chunk.toString()); done(); } });
  const rpc = peer(input, output, handle, signal);
  t.after(rpc.close);
  return { ...rpc, input, output, sent };
}

test("two socket-like endpoints initiate simultaneous, nested and out-of-order calls", timeout, async t => {
  const [a, b] = duplexPair({ highWaterMark: 1 });
  const release = Promise.withResolvers<void>();
  const left = peer(a, a, async (method, body) => ({ method, body }), signal);
  const right = peer(b, b, async (method, body, until) => {
    if (method === "tools.nested") return right.call("inner", body, until);
    if (method === "slow") await release.promise;
    return body;
  }, signal);
  t.after(() => { release.resolve(); left.close(); right.close(); });
  const slow = left.call("slow", 1, signal);
  const results = await Promise.all([
    right.call("tools.current", { ok: true }, signal),
    left.call("tools.nested", { path: "変更.md" }, signal),
    left.call("tools.close", undefined, signal),
  ]);
  assert.deepEqual(results, [{ method: "tools.current", body: { ok: true } },
    { method: "inner", body: { path: "変更.md" } }, null]);
  release.resolve();
  assert.equal(await slow, 1);
});

test("arbitrary byte boundaries preserve UTF-8 and multiple frames in one chunk", timeout, async t => {
  const rpc = raw(t);
  const body = { text: "ä💡日本語\r\n" };
  const first = Buffer.from(line(["call", 1, "echo", body]));
  for (const byte of first) rpc.input.write(Buffer.of(byte));
  rpc.input.write(line(["call", 2, "echo", "next"]) + line(["call", 3, "echo", false]));
  await tick();
  assert.deepEqual(rpc.sent, [line(["ok", 1, body]), line(["ok", 2, "next"]), line(["ok", 3, false])]);
});

test("abort propagates independently and late work cannot settle an unrelated request", timeout, async t => {
  const forward = new PassThrough(), reverse = new PassThrough();
  const stop = new AbortController(), entered = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  const a = peer(reverse, forward, echo, signal);
  const b = peer(forward, reverse, async (method, body, until) => {
    if (method === "slow") {
      until.addEventListener("abort", () => aborted.resolve(), { once: true });
      entered.resolve();
      await late.promise;
      throw Error("private late error");
    }
    return body;
  }, signal);
  t.after(() => { late.resolve(); a.close(); b.close(); });
  const waiting = a.call("slow", null, stop.signal);
  await entered.promise;
  stop.abort(Error("private reason"));
  await assert.rejects(waiting, /^Error: RPC cancelled$/);
  await aborted.promise;
  assert.equal(await a.call("second", 2, signal), 2);
  late.resolve();
  await tick();
  assert.equal(await a.call("third", 3, signal), 3);
});

test("a response crossing cancellation, or a cancel crossing completion, is harmless", timeout, async t => {
  const rpc = raw(t);
  const stop = new AbortController();
  const old = rpc.call("old", null, stop.signal);
  stop.abort("secret");
  await assert.rejects(old, /^Error: RPC cancelled$/);
  const active = rpc.call("new", null, signal);
  rpc.input.write(line(["ok", 1, "ignore"]) + line(["ok", 2, 42]));
  assert.equal(await active, 42);
  rpc.input.write(line(["call", 1, "other", true]));
  await tick();
  rpc.input.write(line(["cancel", 1]) + line(["call", 2, "other", false]));
  await tick();
  assert.deepEqual(rpc.sent, [line(["call", 1, "old", null]), line(["cancel", 1]),
    line(["call", 2, "new", null]), line(["ok", 1, true]), line(["ok", 2, false])]);
});

test("malformed, duplicate, unrequested or oversized frames close without surfacing input", timeout, async t => {
  const good = line(["call", 1, "echo", null]);
  for (const invalid of [
    "\n", "not json secret\n", good.replace("\n", "\r\n"), "\r", "[]\n", "{}\n", " " + good,
    '["call",1,"echo",{"key":1,"key":2}]\n', good + good, line(["call", 2, "skip", null]),
    line(["call", 1, "invalid method", null]), line(["call", 1, "echo"]), line(["cancel", 1]),
    line(["call", 1.5, "echo", true]), line(["ok", 1, "secret"]), line(["error", 1, "secret"]),
    Buffer.concat([Buffer.from('["call",1,"echo","'), Buffer.of(255), Buffer.from('"]\n')]),
    Buffer.alloc(1024 * 1024, 97),
  ]) {
    const rpc = raw(t);
    rpc.input.write(invalid);
    await rpc.closed;
    assert.ok(rpc.input.destroyed && rpc.output.destroyed);
    await assert.rejects(rpc.call("echo", "secret", signal), unavailable);
    assert.doesNotMatch(rpc.sent.join(""), /secret/);
  }
});

test("the wire limit counts bytes including LF and local serialization failures consume no ID", timeout, async t => {
  const rpc = raw(t);
  const max = 1024 * 1024 - Buffer.byteLength(line(["call", 1, "echo", ""]));
  const huge = "a".repeat(max);
  const cycle: { self?: object } = {};
  cycle.self = cycle;
  for (const body of [huge + "1", "あ".repeat(Math.ceil(max / 3)), cycle, 1n, Infinity, Error("private")]) {
    await assert.rejects(rpc.call("echo", body, signal), unavailable);
  }
  await assert.rejects(rpc.call("bad\nname", 1, signal), unavailable);
  await assert.rejects(rpc.call("echo", null, AbortSignal.abort(Error("secret"))), unavailable);
  assert.deepEqual(rpc.sent, []);
  const pending = rpc.call("echo", huge, signal);
  assert.equal(Buffer.byteLength(rpc.sent[0]), 1024 * 1024);
  rpc.input.write(line(["ok", 1, "done"]));
  assert.equal(await pending, "done");
});

test("handler errors and oversized responses produce only a fixed error frame", timeout, async t => {
  const rpc = raw(t, async method => {
    if (method === "throw") throw Error("private diagnostic");
    if (method === "big") return "s".repeat(1024 * 1024);
    if (method === "broken") return { toJSON() { throw Error("private serialization"); } };
    return "ok";
  });
  for (const [index, method] of ["throw", "big", "broken", "still.open"].entries()) {
    rpc.input.write(line(["call", index + 1, method, "private body"]));
  }
  await tick();
  assert.deepEqual(rpc.sent, [line(["error", 1]), line(["error", 2]), line(["error", 3]), line(["ok", 4, "ok"])]);
  const refused = rpc.call("other", null, signal);
  rpc.input.write(line(["error", 1]));
  await assert.rejects(refused, unavailable);
});

test("both directions bound simultaneous work and recover capacity after completion", timeout, async t => {
  const gate = Promise.withResolvers<void>();
  let started = 0;
  const rpc = raw(t, async () => { started++; await gate.promise; return true; });
  const requests = Array.from({ length: 16 }, (_, i) => rpc.call("work", i, signal));
  await assert.rejects(rpc.call("excess", {}, signal), unavailable);
  for (let i = 1; i <= 17; i++) rpc.input.write(line(["call", i, "work", i]));
  await tick();
  assert.equal(started, 16);
  assert.ok(rpc.sent.includes(line(["error", 17])));
  for (let i = 1; i <= 16; i++) rpc.input.write(line(["ok", i, i]));
  assert.equal((await Promise.all(requests)).length, 16);
  gate.resolve();
  await tick();
  const last = rpc.call("more", {}, signal);
  rpc.input.write(line(["ok", 17, 17]));
  assert.equal(await last, 17);
});

test("backpressure queues writes, then drains them in order and releases listeners on close", timeout, async () => {
  const input = new PassThrough(), writes: string[] = [], release: (() => void)[] = [];
  const output = new Writable({ highWaterMark: 1, write(chunk, _enc, done) {
    writes.push(chunk.toString());
    release.push(done);
  } });
  const rpc = peer(input, output, echo, signal);
  const first = rpc.call("first", null, signal), second = rpc.call("second", true, signal);
  assert.equal(writes.length, 1);
  assert.equal(output.writableLength, Buffer.byteLength(writes[0]));
  release.shift()!();
  await tick();
  assert.deepEqual(writes, [line(["call", 1, "first", null]), line(["call", 2, "second", true])]);
  rpc.close();
  rpc.close();
  await Promise.all([rpc.closed, assert.rejects(first, unavailable), assert.rejects(second, unavailable)]);
  release.shift()!();
  await tick();
  assert.equal(input.listenerCount("data"), 0);
  assert.equal(output.listenerCount("drain"), 0);
});

test("EOF, partial EOF, abort and stream errors close both directions and interrupt handlers", timeout, async t => {
  for (const reason of ["eof", "partial", "input", "output", "abort", "write"]) {
    const input = new PassThrough(), stop = new AbortController();
    const output = new Writable({ write(_chunk, _encoding, done) {
      done(reason === "write" ? Error("private error") : undefined);
    } });
    const interrupted = Promise.withResolvers<void>();
    const rpc = peer(input, output, async (_method, _body, until) => {
      until.addEventListener("abort", () => interrupted.resolve(), { once: true });
      await interrupted.promise;
      throw Error("private diagnostic");
    }, stop.signal);
    t.after(rpc.close);
    input.write(line(["call", 1, "pending", null]));
    const request = rpc.call("pending", "private", signal);
    if (reason === "eof") input.end();
    if (reason === "partial") input.end('["ok",1,');
    if (reason === "input") input.destroy(Error("private input"));
    if (reason === "output") output.destroy(Error("private output"));
    if (reason === "abort") stop.abort("private reason");
    await Promise.all([rpc.closed, interrupted.promise, assert.rejects(request, unavailable)]);
    await tick();
  }
});
