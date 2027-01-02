import assert from "node:assert/strict";
import { duplexPair } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { Pool } from "pg";
import { host } from "../../poc/web/http.ts";
import type { liveSession } from "../../poc/web/live.ts";
import type { LiveConfig } from "../../poc/web/types.ts";
import { control } from "./control.ts";
import { peer } from "./peer.ts";
import { residentApp } from "./server.ts";

const timeout = { timeout: 3000 };
const revision = "a".repeat(40);
const request = { names: ["lab/public"], kiro: false, revision };
const config: LiveConfig = { mode: "github", runtime: "flowers", persistent: true, repositories: [], models: ["ollama"] };
const tab = "X-Iris-Session";
const origin = "http://" + host;

function fixture(t: TestContext, pause?: "open" | "close") {
  const pool = {} as Pool;
  const sessions: { signal: AbortSignal; closes: number; publish: boolean }[] = [];
  const gate = Promise.withResolvers<void>();
  const start: typeof liveSession = async (db, names, kiro, signal, deps, flowers, persistent) => {
    assert.equal(db, pool);
    assert.deepEqual(names, request.names);
    assert.equal(kiro, false);
    assert.ok(deps && flowers && persistent);
    const session = { signal, closes: 0, publish: typeof deps.publish === "function" };
    sessions.push(session);
    if (pause === "open") await gate.promise;
    return {
      config, getConfig: async () => config, list: async () => [],
      start: async () => undefined, approve: async () => false, cancel: async () => false,
      async close() {
        session.closes++;
        if (pause === "close") await gate.promise;
      },
    };
  };
  const bridge = control(pool, revision, "index", start);
  const app = residentApp(bridge.active, async () => true, "index");
  t.after(async () => { gate.resolve(); await bridge.close(); });

  function connect() {
    const [client, server] = duplexPair();
    // duplexPair does not relay destroy() to the remote endpoint like a Unix socket.
    server.once("close", () => client.destroy());
    const rpc = peer(client, client, async () => { throw Error(); }, t.signal);
    t.after(rpc.close);
    bridge.attach(server);
    const call = (method: string, body: unknown, signal = t.signal) => rpc.call(method, body, signal);
    async function open() {
      const result = await call("session.open", request) as { launch: string; revision: string };
      assert.equal(result.revision, revision);
      assert.match(result.launch, /^[0-9a-f]{64}$/);
      return result.launch;
    }
    return { client, server, open, call };
  }

  const get = (path: string, headers = {}) => app.request(origin + path, { headers: { host, ...headers } });
  const exchange = (launch: string, headers = {}) => app.request(origin + "/api/session", {
    method: "POST", headers: { host, origin, authorization: "Bearer " + launch, ...headers },
  });
  async function login(launch: string) {
    const response = await exchange(launch);
    assert.equal(response.status, 204);
    const cookie = response.headers.getSetCookie()[0].split(";")[0];
    const key = response.headers.get(tab);
    assert.ok(key && cookie);
    return { cookie, [tab]: key };
  }
  return { bridge, sessions, connect, get, exchange, login, release: gate.resolve };
}

test("a connected operator grants exactly one launch exchange, requiring both browser credentials", timeout, async t => {
  const { connect, get, exchange, login } = fixture(t);
  assert.equal((await get("/livez")).status, 204);
  assert.equal((await get("/readyz")).status, 204);
  assert.equal((await get("/")).headers.has("set-cookie"), false);
  assert.equal((await get("/api/config")).status, 403);
  assert.equal((await exchange("a".repeat(64))).status, 403);
  const connection = connect();
  assert.equal((await get("/api/runs")).status, 403);
  const launch = await connection.open();
  assert.equal((await exchange("bad")).status, 403);
  assert.equal((await exchange(launch, { origin: "http://other" })).status, 403);
  const credentials = await login(launch);
  assert.equal((await exchange(launch)).status, 403);
  for (const headers of [{}, { cookie: credentials.cookie }, { [tab]: credentials[tab] },
    { ...credentials, host: "other" }, { ...credentials, origin: "http://other" }]) {
    assert.equal((await get("/api/config", headers)).status, 403);
  }
  const response = await get("/api/config", credentials);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), config);
  assert.deepEqual(await (await get("/api/runs", credentials)).json(), []);
});

test("disconnect revokes access before cleanup and reconnect rotates both credentials", timeout, async t => {
  const { sessions, connect, get, exchange, login, release } = fixture(t, "close");
  const first = connect();
  const launch = await first.open();
  const old = await login(launch);
  assert.equal(connect().server.destroyed, true);
  await assert.rejects(first.open());
  assert.equal((await get("/api/config", old)).status, 200);
  first.client.end();
  await tick();
  assert.equal(sessions[0].signal.aborted, true);
  assert.equal(sessions[0].closes, 1);
  assert.equal((await get("/api/config", old)).status, 403);
  assert.equal(connect().server.destroyed, true);
  release();
  await tick();
  const next = await connect().open();
  assert.equal((await exchange(launch)).status, 403);
  const current = await login(next);
  for (const headers of [old, { ...current, cookie: old.cookie }, { ...current, [tab]: old[tab] }]) {
    assert.equal((await get("/api/runs", headers)).status, 403);
  }
  assert.equal((await get("/api/runs", current)).status, 200);
  assert.equal(sessions.length, 2);
});

test("draft publication needs the boolean opt-in on this exact connection", timeout, async t => {
  const { connect, sessions } = fixture(t);
  for (const allowDraftPR of [undefined, true, false]) {
    const socket = connect();
    const result = await socket.call("session.open", { ...request, allowDraftPR }) as { allowDraftPR?: boolean };
    assert.equal(sessions.at(-1)?.publish, allowDraftPR === true);
    assert.equal(result.allowDraftPR, allowDraftPR || undefined);
    await assert.rejects(socket.call("tools.verifyPublication", { proof: "unbound", sequence: 1 }));
    socket.client.end();
    await tick();
  }
});

test("revision mismatch and invalid session options never reach the live service", timeout, async t => {
  assert.throws(() => control({} as Pool, "main", ""));
  const { bridge, connect, sessions } = fixture(t);
  for (const changes of [{ revision: "b".repeat(40) }, { names: [] }, { names: ["lab/public", "Lab/Public"] },
    { names: ["lab/public/other"] }, { kiro: "yes" }, { extra: 1 }, { allowDraftPR: "true" },
    { allowDraftPR: true, names: ["lab/public", "lab/other"] }, { allowDraftPR: true, extra: 1 }]) {
    const connection = connect();
    await assert.rejects(connection.call("session.open", { ...request, ...changes }));
    assert.equal(connection.server.destroyed, true);
    await tick();
    assert.equal(bridge.active(), undefined);
    assert.equal(sessions.length, 0);
  }
});

test("only valid heartbeats extend a live session, and idle connections expire", timeout, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sessions, connect, get, login } = fixture(t);
  const idle = connect();
  await assert.rejects(idle.call("session.ping", null));
  t.mock.timers.tick(15_000);
  await tick();
  assert.equal(idle.server.destroyed, true);
  const connection = connect();
  const credentials = await login(await connection.open());
  t.mock.timers.tick(44_999);
  assert.equal(await connection.call("session.ping", null), true);
  t.mock.timers.tick(44_999);
  await assert.rejects(connection.call("session.ping", {}));
  assert.equal((await get("/api/config", credentials)).status, 200);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(connection.server.destroyed, true);
  assert.equal(sessions[0].signal.aborted, true);
  assert.equal(sessions[0].closes, 1);
  assert.equal((await get("/api/config", credentials)).status, 403);
});

test("cancelling an opening session cannot publish a late launch or reserve the next connection", timeout, async t => {
  const { bridge, connect, sessions, release } = fixture(t, "open");
  const connection = connect();
  const cancel = new AbortController();
  const opening = connection.call("session.open", request, cancel.signal);
  await tick();
  cancel.abort();
  await assert.rejects(opening);
  await tick();
  assert.equal(sessions[0].signal.aborted, true);
  release();
  await tick();
  assert.equal(connection.server.destroyed, true);
  assert.equal(bridge.active(), undefined);
  assert.equal(sessions[0].closes, 1);
  await connect().open();
});

test("shutdown waits for an opening session, closes it once and prevents future attaches", timeout, async t => {
  const { bridge, connect, sessions, release } = fixture(t, "open");
  const connection = connect();
  const rejected = assert.rejects(connection.open());
  await tick();
  assert.equal(sessions.length, 1);
  let stopped = false;
  const shutdown = bridge.close().then(() => { stopped = true; });
  await tick();
  assert.equal(sessions[0].signal.aborted, true);
  assert.equal(stopped, false);
  assert.equal(bridge.active(), undefined);
  release();
  await shutdown;
  await bridge.close();
  await rejected;
  assert.equal(sessions[0].closes, 1);
  assert.equal(bridge.active(), undefined);
  assert.equal(connect().server.destroyed, true);
});
