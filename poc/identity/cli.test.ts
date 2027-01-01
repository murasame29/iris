import assert from "node:assert/strict";
import { test } from "node:test";
import { cliAccess } from "./cli.ts";
import { fixture, fixtureSha } from "./github.ts";

const repo = "lab/fixture";
const paths = ["/user", "/user/memberships/orgs/lab", "/repos/" + repo,
  "/repos/" + repo + "/contents/add.js?ref=" + fixtureSha];
const user = { id: 10, login: "owner", type: "User" };
const org = { id: 20, login: "Lab", type: "Organization" };
const membership = { state: "active", role: "admin", organization: org, user };
const repository = { id: 30, owner: org, full_name: "Lab/fixture", private: true,
  visibility: "private", permissions: { admin: true }, temp_clone_token: "dummy-secret" };
const content = Buffer.from(fixture).toString("base64");
const file = { type: "file", name: "add.js", path: "add.js", sha: "29b385181d203ecb3e293909118bd66d5321dad4",
  size: Buffer.byteLength(fixture), encoding: "base64", content, download_url: "https://example.invalid/dummy-secret" };
const allowed = { ok: true, file: fixture };
const denied = { ok: false, reason: "unavailable" };

function mock(name = repo) {
  const calls: string[][] = [];
  const replies: unknown[] = [user, membership, repository, file];
  const read = cliAccess(name, async args => {
    calls.push(args);
    const reply = replies[paths.indexOf(args.at(-1)!)];
    if (reply instanceof Error) throw reply;
    return typeof reply === "string" ? reply : JSON.stringify(reply);
  });
  async function stopped() {
    assert.deepEqual(await read(), denied);
    const count = calls.length;
    replies.splice(0, 4, user, membership, repository, file);
    assert.deepEqual(await read(), denied);
    assert.equal(calls.length, count);
  }
  return { read, replies, calls, stopped };
}

test("CLI rechecks owner, organization and repository for each read and rechecks the login after reading the file", async () => {
  const { read, calls, replies } = mock();
  assert.deepEqual(await read(), allowed);
  replies[3] = { ...file, content: content.slice(0, 60) + "\n" + content.slice(60) + "\n" };
  assert.deepEqual(await read(), allowed);
  assert.deepEqual(calls, [...paths, "/user", ...paths, "/user"].map(path => ["api", "--hostname", "github.com", "--method", "GET",
    "-H", "Accept: application/vnd.github+json", "-H", "X-GitHub-Api-Version: 2026-03-10", path]));
  assert.doesNotMatch(JSON.stringify(calls), /Authorization|dummy-secret|download_url|ghu_|github_pat_|auth token/);
});

test("malformed repository paths, URLs and CLI options never reach gh", async () => {
  for (const name of ["", "../fixture", "--help", "lab/..", "lab//fixture", "https://github.com/lab/fixture",
    "lab/fixture?ref=main", "lab%2Ffixture", "lab/fixture\n", "lab-/fixture", "lab/" + "x".repeat(101)]) {
    const { calls, stopped } = mock(name);
    await stopped();
    assert.equal(calls.length, 0);
  }
});

test("only the signed-in active organization owner administering the private fixture can read it", async () => {
  const changes = [
    [{ id: 0 }, { type: "Bot" }, { login: "" }, { id: 11 }],
    [{ state: "pending" }, { role: "member" }, { user: null }, { user: { ...user, login: "other" } },
      { organization: { ...org, login: "elsewhere" } }, { organization: { ...org, id: -5 } }],
    [{ private: false }, { visibility: "internal" }, { permissions: { admin: false } }, { full_name: "lab/renamed" },
      { id: Number.MAX_SAFE_INTEGER + 1 }, { owner: { ...org, id: 21 } }, { owner: { ...org, type: "User" } }],
  ];
  for (const [index, cases] of changes.entries()) {
    for (const change of cases) {
      const { replies, calls, stopped } = mock();
      replies[index] = { ...[user, membership, repository][index], ...change };
      await stopped();
      assert.ok(calls.length < 4, "Never fetch contents after a failed identity check");
    }
  }
});

test("replacing an owner, organization or repo while reusing the name permanently stops reads", async () => {
  for (const field of ["user", "org", "repository"]) {
    const { read, replies, calls, stopped } = mock();
    assert.deepEqual(await read(), allowed);
    const nextUser = field === "user" ? { ...user, id: 11 } : user;
    const nextOrg = field === "org" ? { ...org, id: 21 } : org;
    replies[0] = nextUser;
    replies[1] = { ...membership, user: nextUser, organization: nextOrg };
    replies[2] = { ...repository, owner: nextOrg, id: field === "repository" ? 31 : repository.id };
    await stopped();
    assert.equal(calls.filter(args => args.at(-1) === paths[3]).length, 1);
  }
});

test("CLI requires exact file metadata and unmodified bytes, accepting only LF-wrapped base64", async () => {
  const wrong = Buffer.from(fixture.replace("a - b", "a + b")).toString("base64");
  for (const change of [{ type: "symlink" }, { name: "other.js" }, { path: "src/add.js" }, { sha: fixtureSha },
    { size: file.size + 1 }, { encoding: "utf8" }, { content: wrong }, { content: null },
    { content: content + "!" }, { content: " " + content }, { content: content.slice(4) }]) {
    const { replies, stopped } = mock();
    replies[3] = { ...file, ...change };
    await stopped();
  }
});

test("CLI errors on any request permanently deny access without exposing diagnostics or retrying", async t => {
  const logs = (["log", "warn", "error"] as const).map(method => t.mock.method(console, method, () => {}));
  for (const index of paths.keys()) {
    for (const failure of [Error("ghu_dummy_private"), "invalid json dummy-secret", null, []]) {
      const { read, replies, calls, stopped } = mock();
      assert.deepEqual(await read(), allowed);
      replies[index] = failure;
      await stopped();
      assert.equal(calls.length, 5 + index + 1);
    }
  }
  assert.ok(logs.every(log => log.mock.callCount() === 0));
});

test("a login switch or failed user check while fetching the file discards it and stops further reads", async () => {
  for (const last of [{ ...user, id: 88 }, { ...user, type: "Bot" }, null, Error("user lookup failed")]) {
    const replies = [user, membership, repository, file, last];
    const calls: string[] = [];
    const read = cliAccess(repo, async args => {
      calls.push(args.at(-1)!);
      const item = replies.shift();
      if (item instanceof Error) throw item;
      return JSON.stringify(item);
    });
    assert.deepEqual(await read(), denied);
    assert.deepEqual(await read(), denied);
    assert.deepEqual(calls, [...paths, "/user"]);
  }
});

test("a late file response cannot reopen access after a concurrent denial", async () => {
  const waiting = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<string>();
  const calls: string[] = [];
  const read = cliAccess(repo, async args => {
    const path = args.at(-1)!;
    calls.push(path);
    if (calls.length > 4) throw Error("access lost");
    if (path === paths[3]) {
      waiting.resolve();
      return delayed.promise;
    }
    return JSON.stringify([user, membership, repository][paths.indexOf(path)]);
  });
  const earlier = read();
  await waiting.promise;
  assert.deepEqual(await read(), denied);
  delayed.resolve(JSON.stringify(file));
  assert.deepEqual(await earlier, denied);
  assert.deepEqual(await read(), denied);
  assert.deepEqual(calls, [...paths, "/user"]);
});
