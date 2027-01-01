import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, fixtureSha, memberAccess } from "./github.ts";

const repo = "lab/fixture";
const expected = { appId: 11, installationId: 22, ownerId: 33, repoId: 44 };
const member = { id: "55", token: "ghu_dummy_member" };
const me = { id: 55 };
const app = { id: 22, app_id: 11, account: { type: "Organization", id: 66, login: "Lab" },
  suspended_at: null, repository_selection: "selected", permissions: { contents: "read", metadata: "read" } };
const other = { ...app, id: 23, account: { ...app.account, id: 67, login: "elsewhere" } };
const installs = { total_count: 2, installations: [other, app] };
const target = { id: 44, owner: { id: 66 }, full_name: "Lab/fixture", private: true, visibility: "private",
  permissions: { pull: true, push: false } };
const list = { total_count: 1, repositories: [target] };
const paths = ["/user", "/user/installations?per_page=100", "/user/installations/22/repositories?per_page=2",
  "/repos/lab/fixture", "/repos/lab/fixture/contents/add.js?ref=" + fixtureSha];
const first = [me, installs, list, target, fixture];
const success = { ok: true, file: fixture };
const unavailable = { ok: false, reason: "unavailable" };
const reauthenticate = { ok: false, reason: "reauthenticate" };
const unexpected = { ok: false, reason: "unexpected_fixture" };

function client(replies: unknown[], user = member, registration = expected) {
  const calls: string[] = [];
  const read = memberAccess(repo, registration, user, async (url, options) => {
    calls.push(url);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    assert.equal(options.cache, "no-store");
    const headers = new Headers(options.headers);
    assert.equal(headers.get("Authorization"), "Bearer " + member.token);
    assert.equal(headers.get("Accept"), url.includes("/contents/") ? "application/vnd.github.raw+json" : "application/vnd.github+json");
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    if (reply instanceof Response) return reply;
    return typeof reply === "string" ? new Response(reply) : Response.json(reply);
  });
  return { read, calls };
}

test("member access verifies one selected private repo, tolerates other installations of that App and never represents B", async () => {
  const active = { ...member, id: "" }, pins = { ...expected };
  const { calls, read } = client([...first, me, target, fixture], active, pins);
  // Mutating caller-owned settings must not change the token or any expected ID.
  active.token = "ghu_other";
  pins.repoId++;
  pins.ownerId = me.id;
  assert.deepEqual(await read("B"), unavailable);
  assert.equal(calls.length, 0);
  assert.deepEqual(await read("A"), success);
  assert.deepEqual(await read("B"), unavailable);
  assert.deepEqual(await read("A"), success);
  assert.deepEqual(calls, [...paths, paths[0], paths[3], paths[4]].map(path => "https://api.github.com" + path));
});

test("invalid registration, owner login and identity changes fail before accessing protected data", async () => {
  const never = async () => assert.fail("No request expected");
  for (const key of Object.keys(expected)) {
    assert.throws(() => memberAccess(repo, { ...expected, [key]: 0 }, member, never));
  }
  assert.throws(() => memberAccess(repo, expected, { ...member, token: "ghs_invalid" }, never));
  assert.throws(() => memberAccess("lab/fixture?ref=main", expected, member, never));
  for (const [id, supplied] of [[33, ""], [33, "33"], [56, "55"]] as const) {
    const { calls, read } = client([{ id }], { ...member, id: supplied });
    assert.deepEqual(await read("A"), reauthenticate);
    assert.equal(calls.length, 1);
  }
  const { calls, read } = client([...first, { id: 56 }], { ...member, id: "" });
  assert.deepEqual(await read("A"), success);
  assert.deepEqual(await read("A"), reauthenticate);
  assert.equal(calls.length, 6);
});

test("an unexpected, ambiguous, suspended or overprivileged installation cannot select repositories", async () => {
  const changed = (patch: object) => ({ total_count: 1, installations: [{ ...app, ...patch }] });
  for (const bad of [changed({ id: 23 }), changed({ app_id: 12 }), changed({ suspended_at: "date" }),
    changed({ account: other.account }), changed({ repository_selection: "all" }),
    changed({ permissions: { ...app.permissions, issues: "read" } }), { ...installs, total_count: 3 },
    { ...installs, installations: [{ ...other, app_id: 12 }, app] }, { ...installs, installations: [app, app] }]) {
    const { read, calls } = client([me, bad]);
    assert.deepEqual(await read("A"), unexpected);
    assert.equal(calls.length, 2);
  }
});

test("member access rejects wider selections and checks repository identity and read-only permissions on every read", async () => {
  for (const bad of [{ total_count: 0, repositories: [] }, { total_count: 2, repositories: [target, target] },
    { ...list, total_count: 2 }, ...[{ id: 45 }, { private: false }, { visibility: "internal" },
      { full_name: "lab/other" }, { owner: { id: 67 } }, { permissions: { ...target.permissions, admin: true } },
    ].map(patch => ({ ...list, repositories: [{ ...target, ...patch }] }))]) {
    const { read, calls } = client([me, installs, bad]);
    assert.deepEqual(await read("A"), unexpected);
    assert.equal(calls.length, 3);
  }
  for (const patch of [{ id: 45 }, { owner: { id: 67 } }, { private: false }, { permissions: { pull: true, push: true } },
    { permissions: { ...target.permissions, admin: true } }, { permissions: { ...target.permissions, triage: true } }]) {
    const { read, calls } = client([...first, me, { ...target, ...patch }]);
    assert.deepEqual(await read("A"), success);
    assert.deepEqual(await read("A"), unexpected);
    assert.equal(calls.length, 7);
  }
  assert.deepEqual(await client([me, installs, list, target, "dummy-secret"]).read("A"), unexpected);
});

test("only a direct repository 404 signals lost access, never a missing file, setup failure or outage", async () => {
  const missing = () => new Response("dummy-secret", { status: 404 });
  for (const index of [0, 1, 2, 4]) {
    const { read } = client([...first.slice(0, index), missing()]);
    assert.deepEqual(await read("A"), unavailable);
  }
  for (const [result, denial] of [[missing(), { ok: false, reason: "no_access" }],
    [new Response(null, { status: 401 }), reauthenticate], [new Response(null, { status: 403 }), unavailable],
    [new Error("dummy-secret"), unavailable], [Response.redirect("https://example.invalid/"), unavailable]] as const) {
    const { read, calls } = client([...first, me, result]);
    assert.deepEqual(await read("A"), success);
    assert.deepEqual(await read("A"), denial);
    assert.equal(calls.length, 7);
  }
});
