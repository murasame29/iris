import assert from "node:assert/strict";
import { test } from "node:test";
import { githubCatalog, type Repository } from "./github.ts";

const user = { id: 17, type: "User", login: "private-user", email: "never-publish@example.invalid" };
const fullName = "Lab/Example";
const meta = {
  id: 77, owner: { id: 42, type: "Organization", login: "Lab" }, name: "Example", full_name: fullName,
  visibility: "public", private: false, archived: false, disabled: false, fork: false,
  default_branch: "release/v1.2", permissions: { pull: true, push: false }, url: "https://untrusted.invalid/",
};
const sha = "1".repeat(40);
const head = { ref: "refs/heads/release/v1.2", object: { type: "commit", sha } };
const expected: Repository = { id: 77, name: fullName, branch: meta.default_branch, sha, ownerId: "17", canPush: false };
const signal = new AbortController().signal;
const repoPath = "/repos/" + fullName;
const refPath = repoPath + "/git/ref/heads/" + meta.default_branch;

const graph = {
  data: {
    viewer: { databaseId: user.id, login: user.login },
    repository: {
      databaseId: meta.id, name: meta.name, nameWithOwner: fullName,
      owner: { __typename: meta.owner.type, databaseId: meta.owner.id, login: meta.owner.login },
      visibility: "PUBLIC", isPrivate: false, isArchived: false, isDisabled: false, isFork: false,
      viewerPermission: "READ", defaultBranchRef: { name: meta.default_branch, target: { __typename: "Commit", oid: sha } },
    },
  },
};

function setup(query?: (signal: AbortSignal) => Promise<string>) {
  const calls: string[][] = [];
  const data: Record<string, unknown> = { "/user": user, [repoPath]: meta, [refPath]: head };
  const live = structuredClone(graph);
  const names = [fullName];
  const catalog = githubCatalog(names, async (args, signal) => {
    calls.push(args);
    if (args[1] === "graphql") return query ? query(signal) : JSON.stringify(live);
    return JSON.stringify(data[args.at(-1)!]);
  });
  return { data, live, calls, names, ...catalog };
}

test("list uses configured GET routes and current uses one read-only query with pinned string variables", async () => {
  const { list, current, names, calls } = setup();
  names[0] = "other/repo";
  assert.equal(await current(expected, signal), false);
  assert.equal(calls.length, 0);
  const repos = await list(signal);
  assert.deepEqual(repos, [expected]);
  assert.ok(Object.isFrozen(repos[0]));
  assert.equal(await current({ ...repos[0] }, signal), true);
  const paths = ["/user", repoPath, refPath, "/user"];
  assert.deepEqual(calls.slice(0, 4), paths.map(path => ["api", "--hostname", "github.com", "--method", "GET",
    "-H", "Accept: application/vnd.github+json", "-H", "X-GitHub-Api-Version: 2026-03-10", path]));
  const query = calls[4][7];
  assert.deepEqual(calls[4], ["api", "graphql", "--hostname", "github.com", "--method", "POST",
    "-f", query, "-f", "owner=Lab", "-f", "name=Example"]);
  assert.match(query, /^query=query IrisCurrent\(\$owner: String!, \$name: String!\)/);
  assert.match(query, /repository\(owner: \$owner, name: \$name\)/);
  assert.doesNotMatch(query, /mutation|Lab|Example|private-user|never-publish/);
  for (const changed of [{ id: 1 }, { ownerId: "1" }, { name: "https://untrusted.invalid/" },
    { canPush: true }, { branch: "heads/main" }, { sha: "2".repeat(40) }]) {
    assert.equal(await current({ ...expected, ...changed }, signal), false);
  }
  assert.equal(calls.length, 5);
});

test("invalid, duplicate or excessive server configuration is rejected before any lookup", async () => {
  let calls = 0;
  const read = async () => { calls++; return ""; };
  for (const names of [["../repo"], ["Lab/.."], ["owner//repo"], ["https://example.org/repo"],
    ["owner/repo?x"], ["owner/repo#tag"], ["repo"], ["a/b/c"], ["a/b%2fc"], ["--host/x"], ["a/b\n"],
    ["A/b", "a/B"], Array.from({ length: 9 }, (_, i) => "owner/repo-" + i)]) {
    assert.throws(() => githubCatalog(names, read), /configuration/);
  }
  assert.deepEqual(await githubCatalog([], read).list(signal), []);
  assert.equal(calls, 0);
});

test("a changed login, user ID, repo ID, owner, access or default branch revokes the catalog", async () => {
  for (const [path, field] of [
    ["/user", { id: 18 }], ["/user", { login: "someone-else" }], ["/user", { type: "Bot" }],
    [repoPath, { id: 78 }], [repoPath, { owner: { ...meta.owner, id: 43 } }],
    [repoPath, { full_name: "Lab/renamed" }], [repoPath, { name: "other" }],
    [repoPath, { archived: true }], [repoPath, { disabled: true }], [repoPath, { fork: true }],
    [repoPath, { private: true }], [repoPath, { visibility: "internal" }], [repoPath, { default_branch: "main" }],
    [repoPath, { permissions: { pull: false, push: true } }], [repoPath, { permissions: null }],
  ] as const) {
    const { calls, data, list, current } = setup();
    const [repo] = await list(signal);
    const original = data[path] as object;
    data[path] = { ...original, ...field };
    await assert.rejects(list(signal), /could not be verified/);
    const after = calls.length;
    data[path] = original;
    assert.equal(await current(repo, signal), false);
    await assert.rejects(list(signal), /could not be verified/);
    assert.equal(calls.length, after);
  }
});

test("current rejects partial data, errors, changed identities, lost access and invalid branch targets", async () => {
  const { viewer, repository: r } = graph.data;
  const ref = r.defaultBranchRef;
  const invalid = [
    { ...graph, errors: [{ message: "ghu_private" }] }, { data: null }, { data: { viewer } },
    { data: { repository: r } }, { data: { repository: r, viewer: { ...viewer, databaseId: 18 } } },
    { data: { repository: r, viewer: { ...viewer, login: "other" } } },
    ...[
      { databaseId: 78 }, { name: "Renamed" }, { nameWithOwner: "Other/Example" },
      { owner: null }, { owner: { ...r.owner, databaseId: 43 } }, { owner: { ...r.owner, login: "Other" } },
      { owner: { ...r.owner, __typename: "User" } }, { isArchived: true }, { isDisabled: true },
      { isFork: true }, { isPrivate: true }, { visibility: "INTERNAL" }, { isPrivate: undefined },
      { viewerPermission: null }, { viewerPermission: "OTHER" }, { defaultBranchRef: null },
      { defaultBranchRef: { ...ref, name: "main" } }, { defaultBranchRef: { ...ref, target: null } },
      { defaultBranchRef: { ...ref, target: { ...ref.target, __typename: "Tag" } } },
      ...["0".repeat(40), sha.slice(1), "X".repeat(40)].map(oid =>
        ({ defaultBranchRef: { ...ref, target: { ...ref.target, oid } } })),
    ].map(change => ({ data: { viewer, repository: { ...r, ...change } } })),
    { ...graph, extra: "x".repeat(256 * 1024) },
  ];
  for (const query of [...invalid.map(value => async () => JSON.stringify(value)),
    async () => "ghu_private", async () => { throw Error("ghu_private"); }]) {
    const { list, current, calls } = setup(query);
    const [repo] = await list(signal);
    assert.equal(await current(repo, signal), false);
    assert.equal(await current(repo, signal), false);
    await assert.rejects(list(signal), { message: "GitHub repository access could not be verified" });
    assert.equal(calls.length, 5);
  }
});

test("GraphQL permission levels match the REST push bit for individual and organization owners", async () => {
  for (const [permission, push] of [["READ", false], ["TRIAGE", false], ["WRITE", true],
    ["MAINTAIN", true], ["ADMIN", true]] as const) {
    const { list, current, data, live } = setup();
    data[repoPath] = { ...meta, owner: { ...meta.owner, type: "User" }, permissions: { pull: true, push } };
    live.data.repository.owner.__typename = "User";
    live.data.repository.viewerPermission = permission;
    const [repo] = await list(signal);
    assert.equal(await current(repo, signal), true);
  }
});

test("malformed default branches never form a request and a tag or invalid HEAD cannot be selected", async () => {
  for (const name of ["", "/path", "a//b", "../main", "foo.lock", "HEAD", "main?x", "a#b", "a%2fb", "main\n"]) {
    const { list, calls, data } = setup();
    data[repoPath] = { ...meta, default_branch: name };
    await assert.rejects(list(signal));
    assert.deepEqual(calls.map(args => args.at(-1)), ["/user", repoPath]);
  }
  for (const value of [{ ref: "refs/tags/release/v1.2" }, { object: { type: "tag", sha } },
    ...["", "0".repeat(40), "f".repeat(39), "Z".repeat(40)].map(sha => ({ object: { type: "commit", sha } }))]) {
    const { list, data } = setup();
    data[refPath] = { ...head, ...value };
    await assert.rejects(list(signal));
  }
});

test("HEAD and push rights must be refreshed explicitly, stale selections cannot be substituted", async () => {
  const { list, current, data, live } = setup();
  const [first] = await list(signal);
  data[refPath] = { ...head, object: { ...head.object, sha: "a".repeat(40) } };
  live.data.repository.defaultBranchRef.target.oid = "a".repeat(40);
  assert.equal(await current(first, signal), false);
  assert.equal(await current({ ...first, sha: "a".repeat(40) }, signal), false);
  const [second] = await list(signal);
  assert.equal(await current(first, signal), false);
  assert.equal(await current(second, signal), true);
  data[repoPath] = { ...meta, permissions: { pull: true, push: true } };
  live.data.repository.viewerPermission = "WRITE";
  assert.equal(await current(second, signal), false);
  const [third] = await list(signal);
  assert.equal(third.canPush, true);
  assert.equal(await current(third, signal), true);
});

test("a switch after the metadata request or a later invalid entry cannot publish a partial list", async () => {
  let count = 0;
  const switched = githubCatalog([fullName], async args => {
    const path = args.at(-1);
    if (path === "/user") return JSON.stringify(++count === 1 ? user : { ...user, id: 18 });
    return JSON.stringify(path === repoPath ? meta : head);
  });
  await assert.rejects(switched.list(signal));
  assert.equal(count, 2);
  const partial = githubCatalog([fullName, "Lab/hidden"], async args => {
    const path = args.at(-1);
    return JSON.stringify(path === "/user" ? user : path === repoPath ? meta : path === refPath ? head : { private: true });
  });
  await assert.rejects(partial.list(signal));
  assert.equal(await partial.current(expected, signal), false);
});

test("cancellation and a deadline stop even an unresponsive CLI without exposing its raw diagnostics", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const waiting = Promise.withResolvers<AbortSignal>();
    const catalog = githubCatalog([fullName], async (_args, signal) => {
      waiting.resolve(signal);
      return new Promise<string>(() => {});
    });
    const pending = catalog.list(controller.signal);
    const passed = await waiting.promise;
    if (cancel) controller.abort(Error("private cancellation"));
    else t.mock.timers.tick(30_000);
    await assert.rejects(pending, { message: "GitHub repository access could not be verified" });
    assert.equal(passed.aborted, true);
  }
  for (const read of [async () => { throw Error("ghu_private"); }, async () => "ghu_private",
    async () => JSON.stringify({ ...user, extra: "x".repeat(256 * 1024) })]) {
    await assert.rejects(githubCatalog([fullName], read).list(signal), error =>
      error instanceof Error && !/ghu_private|private-user|never-publish/.test(String(error.stack)));
  }
});

test("a concurrent list refresh invalidates a query for the old selection", async () => {
  const answer = Promise.withResolvers<string>();
  const { list, current, data } = setup(() => answer.promise);
  const [repo] = await list(signal);
  const pending = current(repo, signal);
  data[refPath] = { ...head, object: { ...head.object, sha: "a".repeat(40) } };
  await list(signal);
  answer.resolve(JSON.stringify(graph));
  assert.equal(await pending, false);
});

test("aborting a query denies this check while only a CLI timeout revokes the catalog", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const waiting = Promise.withResolvers<AbortSignal>();
    const { list, current } = setup(async signal => {
      waiting.resolve(signal);
      return new Promise<string>(() => {});
    });
    const [repo] = await list(signal);
    const pending = current(repo, controller.signal);
    const passed = await waiting.promise;
    if (cancel) controller.abort();
    else t.mock.timers.tick(10_000);
    assert.equal(await pending, false);
    assert.equal(passed.aborted, true);
    if (cancel) assert.deepEqual(await list(signal), [expected]);
    else await assert.rejects(list(signal), /could not be verified/);
  }
});
