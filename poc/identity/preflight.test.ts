import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fixture, fixtureSha, github } from "./github.ts";
import { probeIdentity } from "./run.ts";

const installation = { id: 61, app_id: 7, account: { id: 8, login: "example", type: "Organization" }, suspended_at: null,
  repository_selection: "selected", permissions: { contents: "read", metadata: "read" } };
const repository = { id: 17, owner: { id: 8 }, full_name: "example/private", private: true, permissions: { pull: true, push: false } };
const user = (token: string) => ({ token, id: "" });
const settings = { repo: repository.full_name, ref: fixtureSha, users: { A: user("ghu_dummy_a"), B: user("ghu_dummy_b") } };
const api = "https://api.github.com";
const repo = api + "/repos/" + settings.repo;
const installations = api + "/user/installations?per_page=100";
const raw = repo + "/contents/add.js?ref=" + fixtureSha;

// Exercise the CLI entry point without giving the child any inherited credentials.
const mock = `
let gets = 0;
globalThis.fetch = async (url, init) => {
  if (++gets > 8 || init.method !== "GET" || init.redirect !== "error") throw Error();
  const a = init.headers.Authorization === "Bearer " + process.env.IRIS_TOKEN_A;
  if (!a && init.headers.Authorization !== "Bearer " + process.env.IRIS_TOKEN_B) throw Error();
  if (url === "${api}/user") return Response.json({ id: a ? 81 : 82 });
  if (url === "${installations}") {
    const list = a ? [${JSON.stringify(installation)}] : [];
    return Response.json({ total_count: list.length, installations: list });
  }
  if (url === "${repo}") return a ? Response.json(${JSON.stringify(repository)}) : new Response("", { status: 404 });
  if (url === "${raw}" && a && gets === 8) return new Response(${JSON.stringify(fixture)});
  throw Error("dummy-secret");
};
`;

test("explicit GET-only preflight needs just two tokens and the repo, no Enter, IDs or SHA", t => {
  const env = { IRIS_TEST_REPO: settings.repo, IRIS_TOKEN_A: settings.users.A.token, IRIS_TOKEN_B: settings.users.B.token };
  // WSL may drop socket-backed subprocess output. Only synthetic values enter this scratch file.
  const dir = mkdtempSync(join(tmpdir(), "iris-identity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "out");
  function run(args: string[], extra = {}) {
    const fd = openSync(log, "w", 0o600);
    try {
      const result = spawnSync(process.execPath, [
        "--import", "data:text/javascript," + encodeURIComponent(mock), join(import.meta.dirname, "run.ts"), ...args,
      ], { env: { ...env, ...extra }, stdio: ["ignore", fd, fd], timeout: 5000 });
      assert.ifError(result.error);
      return { status: result.status, log: readFileSync(log, "utf8") };
    } finally { closeSync(fd); }
  }
  const flags = ["--github", "--preflight"];
  const ok = run(flags);
  assert.equal(ok.status, 0, ok.log);
  assert.match(ok.log, /"preflight":"passed"/);
  assert.match(ok.log, /B の一覧は空/);
  assert.doesNotMatch(ok.log, /ghu_|return a|example\/private|Enter|dummy-secret/);
  for (const r of [run(flags, { IRIS_ID_A: "999" }), run(flags, { IRIS_TEST_SHA: "HEAD" }),
    run(flags, { IRIS_TOKEN_B: "ghp_dummy" }), run([...flags, "dummy-secret"]), run(["--preflight"])]) {
    assert.equal(r.status, 1);
    assert.doesNotMatch(r.log, /"preflight":"passed"|ghu_|ghp_|return a|dummy-secret/);
  }
});

test("same user, suspended or overprivileged install, wrong App, and incomplete listings stop before repository access", async () => {
  for (const invalid of ["same user", "expired B", "other App", "suspended", "all repos", "other owner", "write", "truncated"]) {
    let repoRequests = 0;
    const read = github(settings, async (url, init) => {
      const a = new Headers(init.headers).get("Authorization") === "Bearer ghu_dummy_a";
      if (url === api + "/user") {
        if (!a && invalid === "expired B") return new Response("", { status: 401 });
        return Response.json({ id: a || invalid === "same user" ? 1 : 2 });
      }
      if (url === installations) {
        const item = structuredClone(installation);
        if (!a && invalid === "other App") item.app_id++;
        if (invalid === "all repos") item.repository_selection = "all";
        if (invalid === "other owner") item.account.login = "someone-else";
        if (invalid === "write") item.permissions.contents = "write";
        return Response.json({ total_count: invalid === "truncated" ? 2 : 1,
          installations: [invalid === "suspended" ? { ...item, suspended_at: "date" } : item] });
      }
      repoRequests++;
      throw Error();
    });
    await assert.rejects(probeIdentity(read, () => {}), /Check both identities/);
    assert.equal(repoRequests, 0);
  }
});

test("multiple installations may differ by account, but a shared target must match for both users", async () => {
  const other = { ...installation, id: 62, account: { ...installation.account, login: "elsewhere", id: 9 },
    repository_selection: "all" };
  const target = { ...installation, account: { ...installation.account, login: "Example" } };
  const calls: string[] = [];
  function preflight(b: object[]) {
    calls.length = 0;
    const read = github(settings, async (url, init) => {
      const a = new Headers(init.headers).get("Authorization") === "Bearer ghu_dummy_a";
      if (url === api + "/user") return Response.json({ id: a ? 1 : 2 });
      if (url === installations) {
        const list = a ? [other, installation] : b;
        return Response.json({ total_count: list.length, installations: list });
      }
      calls.push((a ? "A" : "B") + (url === repo ? ":repo" : ":file"));
      if (url === repo) return a ? Response.json(repository) : new Response(null, { status: 404 });
      return new Response(fixture);
    });
    return probeIdentity(read, () => {});
  }
  for (const b of [[other], [target], [target, other]]) {
    assert.deepEqual(await preflight(b), { preflight: "passed" });
    assert.deepEqual(calls, ["B:repo", "A:repo", "A:file"]);
  }
  for (const b of [[target, target], [{ ...target, id: 63 }], [{ ...target, id: undefined }],
    [{ ...target, account: { ...target.account, id: 10 } }], [{ ...target, account: other.account }],
    [{ ...target, suspended_at: "date" }], [{ ...target, permissions: { ...target.permissions, issues: "read" } }],
    [{ ...other, app_id: 99 }]]) {
    await assert.rejects(preflight(b), /Check both identities/);
    assert.deepEqual(calls, []);
  }
});

test("HTTP revocation during a stream closes it and denies both stored outputs without another upstream read", async () => {
  for (const scenario of ["revoked", "expired", "outage", "file lost", "account changed", "metadata visible", "redirected", "timeout"]) {
    let confirmed = false, ms = 0, storedReads = 0;
    const audit: object[] = [];
    const read = github(settings, async (url, init) => {
      const a = new Headers(init.headers).get("Authorization") === "Bearer ghu_dummy_a";
      if (url === api + "/user") {
        if (confirmed && scenario === "expired") return new Response("dummy-secret", { status: 401 });
        return Response.json({ id: !a ? 2 : confirmed && scenario === "account changed" ? 3 : 1 });
      }
      if (url === installations) return Response.json({ total_count: 1, installations: [installation] });
      if (url === repo) {
        if (!a && scenario !== "metadata visible") return new Response("", { status: 404 });
        if (confirmed && scenario === "outage") throw Error("dummy-secret");
        if (confirmed && scenario === "redirected") {
          return Object.defineProperty(new Response(null, { status: 404 }), "redirected", { value: true });
        }
        if (confirmed && scenario === "revoked" && ms >= 2000) {
          storedReads++;
          return new Response("dummy-secret", { status: 404 });
        }
        return Response.json(repository);
      }
      if (url !== raw || !a) throw Error("dummy-secret");
      if (confirmed && scenario === "file lost") return new Response("", { status: 404 });
      return new Response(fixture);
    });
    const result = probeIdentity(read, e => audit.push(e), async () => { confirmed = true; },
      async () => { ms += scenario === "timeout" ? 60_000 : 2000; }, () => ms);
    if (scenario === "revoked") {
      assert.deepEqual(await result, { detectionMs: 2000, diffDeniedMs: 2000, logsDeniedMs: 2000, streamClosed: true });
      assert.equal(storedReads, 1);
      assert.deepEqual(audit.slice(-3).map(e => [Reflect.get(e, "action"), Reflect.get(e, "reason")]),
        [["stream", "no_access"], ["diff", "discarded"], ["logs", "discarded"]]);
    } else {
      await assert.rejects(result, /not established|polling window|Check both identities/);
      assert.equal(confirmed, scenario !== "metadata visible");
    }
    assert.doesNotMatch(JSON.stringify(audit), /ghu_|return a|edited|dummy-secret|example\/private/);
  }
});
