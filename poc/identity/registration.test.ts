import assert from "node:assert/strict";
import { test } from "node:test";
import { registration } from "./registration.ts";

const repo = "lab/fixture";
const slug = "iris-check";
const clientId = "Iv23abcdefghijklmnop";
const user = { id: 10, login: "owner", type: "User" };
const org = { id: 20, login: "Lab", type: "Organization" };
const membership = { state: "active", role: "admin", organization: org, user };
const fixture = { id: 30, owner: org, full_name: "Lab/fixture", private: true,
  visibility: "private", permissions: { admin: true } };
const app = { id: 40, slug, owner: org, client_id: clientId, permissions: { contents: "read" } };
const installation = { id: 50, app_id: app.id, app_slug: slug, client_id: clientId, account: org,
  repository_selection: "selected", suspended_at: null, permissions: { contents: "read", metadata: "read" } };
const list = { total_count: 1, installations: [installation] };
const replies = {
  "/user": user,
  "/user/memberships/orgs/lab": membership,
  "/repos/lab/fixture": fixture,
  "/apps/iris-check": app,
  "/orgs/lab/installations?per_page=100": list,
};

function check(patch: Partial<Record<keyof typeof replies, unknown>> = {}, calls: string[][] = []) {
  const data: Record<string, unknown> = { ...replies, ...patch };
  return registration(repo, slug, async args => {
    calls.push(args);
    return JSON.stringify(data[args.at(-1)!]);
  });
}

test("owner preflight pins gh to five github.com GETs and returns only matching IDs", async () => {
  const calls: string[][] = [];
  const expected = { clientId, appId: 40, installationId: 50, ownerId: 10, repoId: 30 };
  const metadata = { ...app, external_url: "https://example.invalid/", url: "https://example.invalid/other" };
  assert.deepEqual(await check({ "/apps/iris-check": metadata }, calls), expected);
  assert.deepEqual(calls, Object.keys(replies).map(path => ["api", "--hostname", "github.com", "--method", "GET",
    "-H", "Accept: application/vnd.github+json", "-H", "X-GitHub-Api-Version: 2026-03-10", path]));
  assert.deepEqual(await check({ "/apps/iris-check": { ...app, client_id: undefined, permissions: installation.permissions },
    "/orgs/lab/installations?per_page=100": { total_count: 2, installations: [
      { ...installation, app_id: 41, app_slug: "other", client_id: "different" }, installation,
    ] } }), expected);
});

test("invalid repository names, URLs, options and slugs never reach gh", async () => {
  let calls = 0;
  for (const [name, key] of [["../repo", slug], ["a//repo", slug], ["lab/..", slug],
    ["https://github.com/lab/fixture", slug], [repo + "?x", slug], [repo + "\n", slug],
    [repo, "https://github.com/apps/ok"], [repo, "--help"], [repo, "app/../user"], [repo, "a%2Fb"],
    [repo, ""], [repo, slug + "\n"], [repo, "x".repeat(101)]]) {
    await assert.rejects(registration(name, key, async () => { calls++; return "{}"; }), /slug/);
  }
  assert.equal(calls, 0);
});

test("active organization owner and private repository admin must be the same signed-in user", async () => {
  for (const change of [{ id: 0 }, { type: "Bot" }, { login: "other" }, { id: 11 }]) {
    await assert.rejects(check({ "/user": { ...user, ...change } }), /オーナー/);
  }
  for (const change of [{ state: "pending" }, { role: "member" }, { user: null },
    { organization: { ...org, login: "other" } }, { organization: { ...org, id: -1 } }]) {
    await assert.rejects(check({ "/user/memberships/orgs/lab": { ...membership, ...change } }), /オーナー/);
  }
  for (const change of [{ private: false }, { visibility: "internal" }, { permissions: { admin: false } },
    { owner: { ...org, id: 21 } }, { id: Number.MAX_SAFE_INTEGER + 1 }, { full_name: "lab/renamed" }]) {
    await assert.rejects(check({ "/repos/lab/fixture": { ...fixture, ...change } }), /非公開/);
  }
});

test("an app and its one active, selected installation must agree on identity and permissions", async () => {
  for (const change of [{ owner: { ...org, type: "User" } }, { owner: { ...org, id: 21 } },
    { slug: "other" }, { id: -1 }, { client_id: "ghu_invalid" }, { client_id: "Iv23abcdefghijklmnox" }]) {
    await assert.rejects(check({ "/apps/iris-check": { ...app, ...change } }), /GitHub App/);
  }
  const install = (change: object) => check({ "/orgs/lab/installations?per_page=100":
    { ...list, installations: [{ ...installation, ...change }] } });
  for (const permissions of [{}, null, { contents: "write" }, { contents: "read", metadata: "write" },
    { ...installation.permissions, issues: "read" }]) {
    await assert.rejects(check({ "/apps/iris-check": { ...app, permissions } }), /Contents.*Read-only.*承認/);
    await assert.rejects(install({ permissions }), /Contents.*Read-only.*承認/);
  }
  await assert.rejects(install({ permissions: app.permissions }), /Metadata/);
  for (const change of [{ suspended_at: "2027-01-01" }, { repository_selection: "all" }, { id: "50" },
    { account: { ...org, id: 21 } }, { app_id: 41 }, { app_slug: "other" }, { client_id: "Iv23abcdefghijklmnox" }]) {
    await assert.rejects(install(change), /GitHub App/);
  }
  for (const result of [{ total_count: 0, installations: [] }, { ...list, total_count: 101 },
    { total_count: 2, installations: [installation, installation] }, { ...list, installations: [null] }]) {
    await assert.rejects(check({ "/orgs/lab/installations?per_page=100": result }), /インストール/);
  }
});

test("failed gh requests and malformed responses never surface credentials or private diagnostics", async () => {
  for (const failure of [async () => { throw Error("ghu_private"); }, async () => "ghu_private", async () => "null"]) {
    await assert.rejects(registration(repo, slug, failure), error => error instanceof Error
      && error.message.includes("オーナー") && !String(error.stack).includes("ghu_private"));
  }
});
