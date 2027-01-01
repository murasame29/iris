import assert from "node:assert/strict";
import { test } from "node:test";
import { removedMemberAccess } from "./github.ts";

const repo = "lab/fixture";
const expected = { appId: 11, installationId: 22, repoId: 44, ownerId: 33 };
const member = { id: "55", token: "ghu_dummy_removed" };
const me = { id: 55 };
const app = { id: 22, app_id: 11, account: { id: 66, type: "Organization", login: "Lab" },
  suspended_at: null, repository_selection: "selected", permissions: { contents: "read", metadata: "read" } };
const other = { ...app, id: 23, account: { ...app.account, id: 67, login: "Other" } };
const list = (...installations: unknown[]) => ({ total_count: installations.length, installations });
const status = (code: number) => new Response("dummy-secret", { status: code });
const denied = { ok: false, reason: "no_access" };
const unavailable = { ok: false, reason: "unavailable" };
const reauthenticate = { ok: false, reason: "reauthenticate" };
const unexpected = { ok: false, reason: "unexpected_fixture" };
const urls = ["/user", "/user/installations?per_page=100", "/repos/lab/fixture"].map(p => "https://api.github.com" + p);

function client(replies: unknown[], user = member, registration = expected) {
  const calls: string[] = [];
  const read = removedMemberAccess(repo, registration, user, async (url, options) => {
    calls.push(url);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    assert.equal(options.cache, "no-store");
    assert.ok(options.signal);
    assert.equal(new Headers(options.headers).get("authorization"), "Bearer " + member.token);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply instanceof Response ? reply : Response.json(reply);
  });
  return { read, calls };
}

test("only B's own authenticated repository 404 counts, including when the installation is no longer visible", async () => {
  for (const apps of [list(), list(other), list(app), list(other, app)]) {
    const user = { ...member }, pins = { ...expected };
    const { read, calls } = client([me, apps, status(404)], user, pins);
    user.token = "ghu_other";
    user.id = "77";
    pins.ownerId = me.id;
    pins.appId++;
    assert.deepEqual(await read("A"), unavailable);
    assert.equal(calls.length, 0);
    assert.deepEqual(await read("B"), denied);
    assert.deepEqual(calls, urls);
  }
});

test("invalid credentials, the owner and identity changes cannot establish loss of access", async () => {
  const never = async () => assert.fail("No request expected");
  assert.throws(() => removedMemberAccess(repo + "?ref=other", expected, member, never));
  assert.throws(() => removedMemberAccess(repo, { ...expected, repoId: 0 }, member, never));
  assert.throws(() => removedMemberAccess(repo, expected, { ...member, token: "ghs_invalid" }, never));
  for (const id of [expected.ownerId, 56, 0, "55"]) {
    const { read, calls } = client([{ id }], { ...member, id: id === expected.ownerId ? "" : member.id });
    assert.deepEqual(await read("B"), reauthenticate);
    assert.deepEqual(calls, urls.slice(0, 1));
  }
  const { read, calls } = client([me, list(), status(404), { id: 56 }], { ...member, id: "" });
  assert.deepEqual(await read("B"), denied);
  assert.deepEqual(await read("B"), reauthenticate);
  assert.deepEqual(calls, [...urls, urls[0]]);
});

test("different Apps, inconsistent installations and truncated listings fail before the repository check", async () => {
  for (const apps of [list(null), list(app, app), { ...list(), total_count: 1 }, list({ ...other, app_id: 12 }),
    list({ ...app, id: 23 }), list({ ...app, account: other.account }), list({ ...app, suspended_at: "date" }),
    list({ ...app, repository_selection: "all" }), list({ ...app, permissions: { ...app.permissions, issues: "read" } })]) {
    const { read, calls } = client([me, apps, status(404)]);
    assert.deepEqual(await read("B"), unexpected);
    assert.deepEqual(calls, urls.slice(0, 2));
  }
});

test("a visible repository, early 404, ambiguous error or redirect never proves denial or triggers a contents read", async () => {
  const redirected = Object.defineProperty(status(404), "redirected", { value: true });
  for (const [replies, reason] of [
    [[status(404)], unavailable], [[me, status(404)], unavailable], [[me, list(), { private: true }], unexpected],
    [[me, list(), status(401)], reauthenticate], [[me, list(), status(403)], unavailable],
    [[me, list(), redirected], unavailable], [[me, list(), Response.redirect("https://example.invalid/")], unavailable],
    [[me, list(), Error("ghu_dummy_secret")], unavailable],
  ] as const) {
    const { read, calls } = client([...replies]);
    assert.deepEqual(await read("B"), reason);
    assert.deepEqual(calls, urls.slice(0, replies.length));
  }
});
