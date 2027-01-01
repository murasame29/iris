import assert from "node:assert/strict";
import { test } from "node:test";
import { deniedRun } from "./denied.ts";

const repo = "lab/fixture", slug = "app-check", login = "former-user";
const ids = { ownerId: 10, orgId: 20, repoId: 30, appId: 40, installationId: 50, memberId: 60,
  clientId: "Iv23abcdefghijklmnop" };
const permission = "/repos/" + repo + "/collaborators/" + login + "/permission";
const api = "https://api.github.com";
const repoPath = "/repos/" + repo;
const userPath = "/users/" + login;

function metadata(changes: Partial<typeof ids> = {}): Record<string, unknown> {
  const pin = { ...ids, ...changes };
  const owner = { id: pin.ownerId, login: "owner", type: "User" };
  const org = { id: pin.orgId, login: "Lab", type: "Organization" };
  const permissions = { contents: "read", metadata: "read" };
  return {
    "/user": owner,
    "/user/memberships/orgs/lab": { state: "active", role: "admin", user: owner, organization: org },
    [repoPath]: { id: pin.repoId, owner: org, full_name: repo, private: true, visibility: "private",
      permissions: { admin: true }, temp_clone_token: "dummy-secret" },
    ["/apps/" + slug]: { id: pin.appId, slug, owner: org, client_id: pin.clientId, permissions },
    "/orgs/lab/installations?per_page=100": { total_count: 1, installations: [{ id: pin.installationId,
      app_id: pin.appId, app_slug: slug, account: org, repository_selection: "selected", suspended_at: null, permissions }] },
    [userPath]: { id: pin.memberId, login: "Former-User", type: "User" },
    [permission]: { permission: "none", role_name: "", user: { id: pin.memberId } },
  };
}

function mock() {
  const ownerCalls: string[][] = [], logins: string[][] = [], requests: string[] = [];
  const settings = { before: metadata(), after: metadata(), id: "60", status: 404, loginError: false };
  const probe = (name = login) => deniedRun(repo, slug, name, {
    async run(args) {
      ownerCalls.push(args);
      const value = (requests.length ? settings.after : settings.before)[args.at(-1)!];
      if (!value) throw Error("dummy-secret");
      return JSON.stringify(value);
    },
    async login(clientId, account) {
      logins.push([clientId, account]);
      if (settings.loginError) throw Error("dummy-secret");
      return { id: settings.id, token: "ghu_dummy_former" };
    },
    async send(url, options) {
      requests.push(url);
      assert.equal(options.method, "GET");
      assert.equal(new Headers(options.headers).get("authorization"), "Bearer ghu_dummy_former");
      if (url === api + "/user") return Response.json({ id: 60 });
      if (url === api + "/user/installations?per_page=100") return Response.json({ total_count: 0, installations: [] });
      return new Response("dummy-secret", { status: settings.status });
    },
  });
  return { settings, ownerCalls, logins, requests, probe };
}

test("former member denial is checked between owner snapshots without fetching any content, diff or logs", async () => {
  const { probe, ownerCalls, logins, requests } = mock();
  const report = await probe();
  assert.deepEqual(report, { formerMemberCheck: "passed", repository: "no_access", diff: "discarded",
    logs: "discarded", twoIdentities: "not tested", revocationTiming: "not tested" });
  assert.deepEqual(logins, [[ids.clientId, login]]);
  assert.deepEqual(requests, [api + "/user", api + "/user/installations?per_page=100", api + repoPath]);
  const owner = ["/user", "/user/memberships/orgs/lab", repoPath];
  const snapshot = [...owner, "/apps/" + slug, "/orgs/lab/installations?per_page=100", userPath, permission];
  assert.deepEqual(ownerCalls.map(args => args.at(-1)), [...snapshot, ...snapshot]);
  assert.ok(ownerCalls.every(args => args.slice(0, 5).join(" ") === "api --hostname github.com --method GET"));
  assert.doesNotMatch(JSON.stringify([report, ownerCalls]), /ghu_|dummy-secret|Bearer|\/contents\//);
});

test("changed operator, organization, repo, member or App identity and a regrant invalidate even a real 404", async () => {
  for (const change of [{ ownerId: 11 }, { orgId: 21 }, { repoId: 31 }, { appId: 41 }, { installationId: 51 },
    { memberId: 61 }, { clientId: "Iv23abcdefghijklmnox" }]) {
    const { settings, probe } = mock();
    settings.after = metadata(change);
    await assert.rejects(probe(), /変わりました/);
  }
  const { settings, probe } = mock();
  settings.after[permission] = { permission: "read" };
  await assert.rejects(probe(), /アクセス権/);
});

test("login, owner role and permission evidence must agree before probing as the former member", async () => {
  for (const bad of ["--help", "../owner", "user?x", "x\n"]) {
    const { ownerCalls, probe } = mock();
    await assert.rejects(probe(bad), /usage/);
    assert.equal(ownerCalls.length, 0);
  }
  for (const change of [{ [permission]: { permission: "none", role_name: "read" } },
    { [permission]: { permission: "read" } }, { [userPath]: { id: 10, login, type: "User" } },
    { [permission]: { permission: "none", user: { id: 61 } } }, { [userPath]: { id: 60, login: "other", type: "User" } }]) {
    const { settings, probe, logins } = mock();
    Object.assign(settings.before, change);
    await assert.rejects(probe(), /アクセス権/);
    assert.equal(logins.length, 0);
  }
  for (const loginError of [true, false]) {
    const { settings, probe, requests } = mock();
    settings.id = "61";
    settings.loginError = loginError;
    await assert.rejects(probe(), error => error instanceof Error && !error.message.includes("dummy-secret"));
    assert.equal(requests.length, 0);
  }
});

test("visible metadata, expired credentials and outages are not a denial result", async () => {
  for (const status of [200, 401, 403, 429, 500]) {
    const { settings, probe, requests } = mock();
    settings.status = status;
    await assert.rejects(probe(), /404 を確認できません/);
    assert.equal(requests.length, 3);
  }
});
