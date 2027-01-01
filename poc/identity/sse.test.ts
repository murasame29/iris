import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, get, type IncomingMessage } from "node:http";
import { test, type TestContext } from "node:test";
import { fixture, type Actor } from "./github.ts";
import { serveEvents } from "./sse.ts";
import { task } from "./task.ts";

const frame = 'data: "add.js edited"\n\n';

async function setup(t: TestContext, delay?: (n: number) => Promise<void>) {
  let allowed = true, reads = 0;
  const subject = task("A", "one", async () => {
    const canRead = allowed;
    reads++;
    if (delay) await delay(reads);
    return canRead ? { ok: true, file: fixture } : { ok: false, reason: "no_access" };
  }, () => {});
  assert.ok((await subject.request("A", "fetch")).ok);
  const waits: { signal: AbortSignal; tick: () => void }[] = [];
  function next(signal: AbortSignal) {
    const gate = Promise.withResolvers<void>();
    waits.push({ signal, tick: gate.resolve });
    const cancel = () => gate.resolve();
    signal.addEventListener("abort", cancel, { once: true });
    return gate.promise.finally(() => signal.removeEventListener("abort", cancel));
  }
  // This loopback fixture simulates the identity supplied by the authentication layer.
  const server = createServer((req, res) => {
    serveEvents(res, subject, req.url === "/A" ? "A" : "B", next).catch(error => res.destroy(error));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const { port } = address;
  async function connect(actor: Actor, status = 200) {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get({ host: "127.0.0.1", port, path: "/" + actor, agent: false }, resolve).on("error", reject);
    });
    assert.equal(response.statusCode, status);
    assert.equal(response.headers["cache-control"], "no-store");
    if (status === 200) assert.match(response.headers["content-type"] ?? "", /^text\/event-stream\b/);
    const chunks = response.setEncoding("utf8")[Symbol.asyncIterator]();
    async function event() {
      let data = "";
      while (data.length < frame.length) {
        const chunk = await chunks.next();
        assert.equal(chunk.done, false);
        data += chunk.value;
      }
      assert.equal(data, frame);
    }
    async function ended() {
      assert.equal((await chunks.next()).done, true);
      assert.ok(response.complete);
    }
    return { response, event, ended };
  }
  return { connect, subject, waits, access(value: boolean) { allowed = value; }, reads: () => reads };
}

test("SSE rechecks every event, ends on revocation and denies B and reconnections with empty 204", { timeout: 5000 }, async t => {
  const { connect, waits, access, reads } = await setup(t);
  await (await connect("B", 204)).ended();
  assert.equal(reads(), 1);
  const client = await connect("A");
  await client.event();
  waits[0].tick();
  await client.event();
  assert.equal(reads(), 3);
  access(false);
  waits[1].tick();
  await client.ended();
  access(true);
  await (await connect("A", 204)).ended();
  assert.equal(reads(), 4);
});

test("revocation detected by logs ends every idle SSE response without another tick", { timeout: 5000 }, async t => {
  const { connect, subject, waits, access, reads } = await setup(t);
  const clients = await Promise.all([connect("A"), connect("A")]);
  await Promise.all(clients.map(c => c.event()));
  assert.equal(waits.length, 2);
  access(false);
  assert.deepEqual(await subject.request("A", "logs"), { ok: false, reason: "no_access" });
  await Promise.all(clients.map(c => c.ended()));
  assert.ok(waits.every(w => w.signal.aborted));
  assert.equal(reads(), 4);
});

test("client disconnect aborts the pending SSE wait without revoking the task", { timeout: 5000 }, async t => {
  const { connect, waits, subject, reads } = await setup(t);
  const client = await connect("A");
  await client.event();
  const aborted = once(waits[0].signal, "abort");
  client.response.destroy();
  await aborted;
  assert.equal(reads(), 2);
  assert.ok((await subject.request("A", "logs")).ok);
});

test("revocation closes the socket even while another authorization response is in flight", { timeout: 5000 }, async t => {
  const inFlight = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const { connect, waits, access, subject } = await setup(t, async n => {
    if (n === 3) {
      inFlight.resolve();
      await release.promise;
    }
  });
  const client = await connect("A");
  await client.event();
  waits[0].tick();
  await inFlight.promise;
  access(false);
  assert.deepEqual(await subject.request("A", "diff"), { ok: false, reason: "no_access" });
  await client.ended();
  release.resolve();
  await (await connect("A", 204)).ended();
  assert.equal(waits.length, 1);
});
