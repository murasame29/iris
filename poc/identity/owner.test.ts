import assert from "node:assert/strict";
import { test } from "node:test";
import { runSingleProbe } from "../e2e/run.ts";
import { fixture, fixtureSha } from "./github.ts";
import { ownerAccess } from "./owner.ts";

const expected = { appId: 11, installationId: 22, ownerId: 33, repoId: 44, clientId: "Iv23abcdefghijklmnop" };
const token = "ghu_dummy_only";
const repo = "org/fixture";
const app = { id: 22, app_id: 11, account: { type: "Organization", login: "Org" }, suspended_at: null,
  repository_selection: "selected", permissions: { contents: "read", metadata: "read" } };
const target = { id: 44, full_name: repo, private: true, visibility: "private", permissions: { admin: true } };
const user = { id: 33 };
const apps = { total_count: 1, installations: [app] };
const repos = { total_count: 1, repositories: [target] };
const urls = ["/user", "/user/installations?per_page=100", "/user/installations/22/repositories?per_page=2",
  "/repos/org/fixture/contents/add.js?ref=" + fixtureSha].map(path => "https://api.github.com" + path);
const ok = [user, apps, repos, fixture];
const denied = { ok: false, reason: "unavailable" };

function client(replies: unknown[]) {
  const calls: string[] = [];
  const read = ownerAccess(repo, expected, token, async (url, options) => {
    const index = calls.length % 4;
    calls.push(String(url));
    assert.equal(options?.method, "GET");
    assert.equal(options?.cache, "no-store");
    assert.equal(options?.redirect, "error");
    const headers = new Headers(options?.headers);
    assert.equal(headers.get("authorization"), "Bearer " + token);
    assert.equal(headers.get("accept"), index === 3 ? "application/vnd.github.raw+json" : "application/vnd.github+json");
    const value = replies.shift();
    if (value instanceof Error) throw value;
    if (value instanceof Response) return value;
    return typeof value === "string" ? new Response(value) : Response.json(value);
  });
  return { calls, read };
}

test("the organization owner's App session verifies the same user, installation, one repo and pinned source every time", async () => {
  const { read, calls } = client([...ok, ...ok]);
  for (let i = 0; i < 2; i++) assert.deepEqual(await read(), { ok: true, file: fixture });
  assert.deepEqual(calls, [...urls, ...urls]);
});

test("wrong account, suspended or overprivileged app, wrong repo and wider access stop before reading contents", async () => {
  const install = (override: object) => [user, { ...apps, installations: [{ ...app, ...override }] }];
  const selection = (override: object) => [user, apps, { ...repos, repositories: [{ ...target, ...override }] }];
  for (const replies of [
    [{ id: 34 }], [user, { ...apps, total_count: 2 }], install({ id: 1 }), install({ app_id: 1 }),
    install({ account: { type: "User", login: "org" } }), install({ suspended_at: "2027-01-01" }),
    install({ repository_selection: "all" }), install({ permissions: { ...app.permissions, contents: "write" } }),
    install({ permissions: { ...app.permissions, issues: "read" } }), selection({ id: 2 }),
    selection({ full_name: "org/other" }), selection({ private: false }), selection({ visibility: "internal" }),
    [user, apps, { total_count: 2, repositories: [target, target] }], [user, apps, { ...repos, total_count: 3 }],
  ]) {
    const { read, calls } = client([...replies, ...ok]);
    await assert.rejects(runSingleProbe(read), /Could not verify/);
    assert.deepEqual(await read(), denied);
    assert.deepEqual(calls, urls.slice(0, replies.length));
  }
});

test("lost access invalidates the operator session without falling back or exposing private data", async () => {
  for (const failure of [401, 403, 404, 429, 500].map(status => new Response("dummy-secret", { status }))
    .concat(Response.redirect("https://example.invalid/"))) {
    const { read, calls } = client([...ok, user, apps, repos, failure, ...ok]);
    assert.ok((await read()).ok);
    assert.deepEqual(await read(), denied);
    assert.deepEqual(await read(), denied);
    assert.equal(calls.length, 8);
  }
  for (const failure of ["dummy-secret", new Error("dummy-secret")]) {
    assert.deepEqual(await client([user, apps, repos, failure]).read(), denied);
  }
  assert.throws(() => ownerAccess(repo, expected, "ghp_dummy"), /Invalid owner/);
  assert.throws(() => ownerAccess("org/fixture?ref=other", expected, token), /Invalid owner/);
});
