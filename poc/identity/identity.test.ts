import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, github, type Read, type ReadResult } from "./github.ts";
import { task } from "./task.ts";

const settings = {
  repo: "example/fixture", ref: "a".repeat(40),
  users: { A: { id: "1", token: "ghu_dummy_a" }, B: { id: "2", token: "ghu_dummy_b" } },
};
const response = { id: 100, owner: { id: 11 }, private: true, full_name: settings.repo, permissions: { pull: true, push: false } };
const success = { ok: true, file: fixture } as const;
const denied = { ok: false, reason: "no_access" } as const;

test("an owner gets a patch, never a push, and cannot delegate access by sharing a task ID", async () => {
  const audit: object[] = [];
  const callers: string[] = [];
  const read: Read = async actor => {
    callers.push(actor);
    return actor === "A" ? success : denied;
  };
  const a = task("A", "one", read, e => audit.push(e));
  const b = task("B", "two", read, e => audit.push(e));
  assert.ok((await a.request("A", "fetch")).ok);
  const diff = await a.request("A", "diff");
  assert.ok(diff.ok);
  assert.match(diff.value, /-  return a - b;\n\+  return a \+ b;/);
  assert.deepEqual(await a.request("A", "push"), { ok: false, reason: "read_only" });
  assert.deepEqual(await b.request("B", "fetch"), denied);
  for (const op of ["fetch", "stream", "logs", "diff", "instruct", "cancel", "retry", "push"] as const) {
    assert.deepEqual(await a.request("B", op), { ok: false, reason: "not_owner" });
  }
  assert.deepEqual(callers, ["A", "A", "B"]);
  assert.equal(audit.length, 12);
  assert.deepEqual(audit[0], { actor: "A", task: "one", target: "private-fixture/add.js",
    action: "fetch", allowed: true, reason: "verified" });
  assert.doesNotMatch(JSON.stringify(audit), /return a|ghu_|Bearer|edited/);
});

test("revocation closes an existing stream and regrant cannot revive the stored copy", async () => {
  let result: ReadResult = success;
  const a = task("A", "one", async () => result, () => {});
  await a.request("A", "fetch");
  const stream = a.stream("A");
  assert.equal((await stream.next()).done, false);
  result = denied;
  assert.deepEqual(await stream.next(), { done: true, value: "no_access" });
  result = success;
  assert.equal((await stream.next()).done, true);
  for (const op of ["diff", "logs", "fetch", "retry"] as const) {
    assert.deepEqual(await a.request("A", op), { ok: false, reason: "discarded" });
  }
});

test("a slow success cannot re-open a task discarded by another request", async () => {
  const late = Promise.withResolvers<ReadResult>();
  const results = [Promise.resolve(success), late.promise, Promise.resolve(denied)];
  const a = task("A", "one", () => results.shift()!, () => {});
  await a.request("A", "fetch");
  const pending = a.request("A", "diff");
  assert.deepEqual(await a.request("A", "logs"), denied);
  late.resolve(success);
  assert.deepEqual(await pending, { ok: false, reason: "discarded" });
});

const install = { id: 42, app_id: 10, account: { id: 11, login: "example", type: "Organization" }, suspended_at: null,
  repository_selection: "selected", permissions: { contents: "read", metadata: "read" } };

function setupReply(url: string, init: RequestInit) {
  const a = new Headers(init.headers).get("Authorization") === "Bearer ghu_dummy_a";
  if (url.endsWith("/user")) return Response.json({ id: a ? 1 : 2 });
  if (url.endsWith("/user/installations?per_page=100")) return Response.json({ total_count: 1, installations: [install] });
}

test("only the pinned add.js from the authenticated user's private fixture is read", async () => {
  const calls: [string, RequestInit][] = [];
  const read = github(settings, async (url, options) => {
    calls.push([url, options]);
    return setupReply(url, options) ?? (url.endsWith("/fixture") ? Response.json(response) : new Response(fixture));
  });
  assert.deepEqual(await read("A"), success);
  assert.deepEqual(calls.map(([url]) => url), ["https://api.github.com/user", "https://api.github.com/user",
    "https://api.github.com/user/installations?per_page=100", "https://api.github.com/user/installations?per_page=100",
    "https://api.github.com/repos/example/fixture",
    "https://api.github.com/repos/example/fixture/contents/add.js?ref=" + settings.ref]);
  for (const [i, [, init]] of calls.entries()) {
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.equal(init.cache, "no-store");
    assert.equal(new Headers(init.headers).get("Authorization"), [1, 3].includes(i) ? "Bearer ghu_dummy_b" : "Bearer ghu_dummy_a");
  }
  assert.deepEqual(await read("B"), { ok: false, reason: "unexpected_fixture" });
  assert.equal(new Headers(calls.at(-1)![1].headers).get("Authorization"), "Bearer ghu_dummy_b");
  assert.ok(calls.at(-1)![0].endsWith("/fixture"));
});

test("wrong account, token kind, ambiguous identity or floating ref fails closed", () => {
  assert.throws(() => github({ ...settings, ref: "main" }));
  assert.throws(() => github({ ...settings, repo: "../elsewhere" }));
  assert.throws(() => github({ ...settings, users: { ...settings.users, B: settings.users.A } }));
  assert.throws(() => github({ ...settings, users: { ...settings.users, A: { id: "1", token: "ghs_installation" } } }));
});

test("a runtime actor outside the A/B pair cannot select a credential", async () => {
  let requests = 0;
  const read = github(settings, async () => { requests++; throw Error(); });
  assert.deepEqual(await read("other" as "A"), { ok: false, reason: "reauthenticate" });
  assert.equal(requests, 0);
});

test("changing the caller's token after /user cannot switch the account used for a read", async () => {
  const session = structuredClone(settings);
  const tokens: string[] = [];
  const read = github(session, async (url, init) => {
    const setup = setupReply(url, init);
    if (setup) return setup;
    tokens.push(new Headers(init.headers).get("Authorization")!);
    session.users.A.token = session.users.B.token;
    return url.endsWith("/fixture") ? Response.json(response) : new Response(fixture);
  });
  assert.deepEqual(await read("A"), success);
  assert.deepEqual(tokens, ["Bearer ghu_dummy_a", "Bearer ghu_dummy_a"]);
});

test("an organization or repository change under the same name discards stored results before fetching content", async () => {
  for (const change of [{ id: 101 }, { id: undefined }, { owner: { id: 12 } }]) {
    let contents = 0;
    const read = github(settings, async (url, init) => {
      const setup = setupReply(url, init);
      if (setup) return setup;
      if (url.endsWith("/fixture")) return Response.json(contents ? { ...response, ...change } : response);
      contents++;
      return new Response(fixture);
    });
    const audit: object[] = [];
    const a = task("A", "one", read, e => audit.push(e));
    assert.ok((await a.request("A", "fetch")).ok);
    assert.deepEqual(await a.request("A", "diff"), { ok: false, reason: "unexpected_fixture" });
    assert.deepEqual(await a.request("A", "logs"), { ok: false, reason: "discarded" });
    assert.equal(contents, 1);
    assert.deepEqual(audit.map(e => Reflect.get(e, "reason")), ["verified", "unexpected_fixture", "discarded"]);
    assert.doesNotMatch(JSON.stringify(audit), /example|ghu_|return a/);
  }
});

for (const [status, reason] of [[401, "reauthenticate"], [404, "unavailable"], [403, "unavailable"],
  [429, "unavailable"], [503, "unavailable"], [0, "unavailable"]] as const) {
  test("no credential fallback or data disclosure when Contents returns " + (status || "a network error"), async () => {
    let fail = false;
    let calls = 0;
    const audit: object[] = [];
    const read = github(settings, async (url, init) => {
      calls++;
      const setup = setupReply(url, init);
      if (setup) return setup;
      if (url.endsWith("/fixture")) return Response.json(response);
      if (!fail) return new Response(fixture);
      if (!status) throw new Error("sensitive network error ghu_dummy_a");
      return new Response("sensitive response", { status });
    });
    const a = task("A", "one", read, e => audit.push(e));
    assert.ok((await a.request("A", "fetch")).ok);
    fail = true;
    assert.deepEqual(await a.request("A", "diff"), { ok: false, reason });
    assert.equal((await a.request("A", "logs")).ok, false);
    assert.equal(calls, 9);
    assert.doesNotMatch(JSON.stringify(audit), /sensitive|ghu_|return a/);
  });
}

test("a public repo, write-capable account, or non-fixture file invalidates the experiment", async () => {
  for (const info of [{ ...response, private: false }, { ...response, permissions: { pull: true, push: true } },
    { ...response, full_name: "example/other" }, response]) {
    const read = github(settings, async (url, init) => setupReply(url, init)
      ?? (url.endsWith("/fixture") ? Response.json(info) : new Response("unexpected content")));
    assert.deepEqual(await read("A"), { ok: false, reason: "unexpected_fixture" });
  }
});

test("a denial after the event check but before delivery stops the stream", async () => {
  const results = [success, success, denied];
  const a = task("A", "one", async () => results.shift()!, () => {});
  await a.request("A", "fetch");
  const pending = a.stream("A").next();
  assert.deepEqual(await a.request("A", "logs"), denied);
  assert.deepEqual(await pending, { done: true, value: "discarded" });
});

test("an unexpected lookup exception discards the existing task without exposing the error", async () => {
  const audit: object[] = [];
  let fail = false;
  const a = task("A", "one", async () => {
    if (fail) throw new Error("dummy-secret");
    return success;
  }, event => audit.push(event));
  await a.request("A", "fetch");
  fail = true;
  assert.deepEqual(await a.stream("A").next(), { done: true, value: "unavailable" });
  fail = false;
  assert.deepEqual(await a.request("A", "diff"), { ok: false, reason: "discarded" });
  assert.doesNotMatch(JSON.stringify(audit), /dummy-secret|return a|edited/);
});
