import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import type { Input } from "../../packages/harness/index.ts";
import { matches, type Checks, type Draft } from "../../packages/internal-git/draft.ts";
import { approvedRefs } from "../../packages/internal-git/submission.ts";
import type { Repository } from "../../packages/repositories/github.ts";
import { workflowSha } from "../../poc/flowers/runtime.ts";
import { peer, type Handler } from "./peer.ts";
import { localTools, remoteTools } from "./workspace.ts";

const repo: Repository = { id: 42, name: "Lab/Example", branch: "main", sha: "a".repeat(40), ownerId: "17", canPush: false };
const path = "docs/readme.md";
const original = "Original title\n";
const signal = new AbortController().signal;
const input = (harness: "kiro-cli" | "ollama" = "ollama", sha = repo.sha): Input => ({
  harness, sha, sandboxUid: "edit-1", instruction: "Add a note", signal, deadline: Date.now() + 5000, reviewing() {},
});
const allowed = async () => true;
const failure = { message: "Workspace operation denied" };

type Publisher = NonNullable<Parameters<typeof localTools>[4]>;
async function setup(optIn = false, framed = false, cleanup?: Promise<void>,
  publisher?: Publisher, remotePublish = !!publisher, canPush = !!publisher) {
  const state = { permitted: true, started: 0, prompts: 0, closed: 0, opens: 0, commits: 0, current: 0,
    pause: false, tamper: false, tamperPublication: false, wrongFile: false, skip: false, leak: false, source: original };
  const trace: { method: string; body: unknown }[] = [];
  const entered = Promise.withResolvers<AbortSignal>();
  const stop = new AbortController();
  type Local = NonNullable<Parameters<typeof localTools>[3]>;
  const editor = (billing: "included" | "offline"): Local["kiro"] => (file, authorize) => ({
    billing,
    async run(req) {
      state.started++;
      if (!state.skip) {
        if (!await authorize(req.signal)) throw Error("private diagnostic");
        state.prompts++;
      }
      if (state.pause) {
        entered.resolve(req.signal);
        await new Promise<void>(resolve => req.signal.addEventListener("abort", () => resolve(), { once: true }));
        await cleanup;
      }
      return { kind: "replacement", text: state.leak ? "ghp_" + "Z".repeat(36) : file.source + "New note\n" };
    },
  });
  let toLocal: Handler, toRemote: Handler;
  const local = localTools([repo.name], optIn, async (method, body, until) => {
    trace.push({ method, body });
    return toRemote(method, structuredClone(body), until);
  }, {
    catalog: {
      async list() { return [{ ...repo, canPush }]; },
      async current(r) { state.current++; return state.permitted && r.id === repo.id && r.sha === repo.sha; },
    },
    async open(r) {
      state.opens++;
      let head = r.sha;
      return {
        files: [path, "index.js"],
        read() { return state.source; },
        commit(sha, name, text) {
          assert.equal(name, path);
          assert.equal(sha, head);
          state.source = text;
          return head = (++state.commits).toString(16).padStart(40, "0");
        },
        review(sha) { return { baseSha: repo.sha, headSha: sha, patch: "diff --git a/" + path + " b/" + path + "\n" }; },
        close() { state.closed++; },
      };
    },
    kiro: editor("included"), ollama: editor("offline"),
  }, publisher);
  const remote = remoteTools(async (method, body, until) => {
    trace.push({ method, body: structuredClone(body) });
    const sent = structuredClone(body);
    if (state.tamper && method === "tools.model") (sent as { request: { instruction: string } }).request.instruction = "changed";
    if (state.tamperPublication && method === "tools.publish") {
      (sent as { draft: { ciJobId: string } }).draft.ciJobId = "other";
    }
    const result = await toLocal(method, sent, until);
    if (state.wrongFile && method === "tools.read") return "substitute";
    return structuredClone(result);
  }, stop.signal, remotePublish);
  if (framed) {
    const a = new PassThrough(), b = new PassThrough();
    toRemote = peer(a, b, local.handle, stop.signal).call;
    toLocal = peer(b, a, remote.handle, stop.signal).call;
  } else {
    toLocal = local.handle;
    toRemote = remote.handle;
  }
  const { deps } = remote;
  const [pinned] = await deps.catalog.list(signal);
  const workspace = await deps.open(pinned, signal);
  const file = { workspace, path, source: await workspace.read(path) };
  return { local, remote, deps, state, trace, entered, stop, workspace, file, pinned };
}

test("a pinned Git read authorizes one edit, commit and review, including a follow-up at its new SHA", async t => {
  const { local, remote, deps, trace, workspace, state, file, stop } = await setup(true, true);
  t.after(local.close);
  t.after(() => stop.abort());
  assert.deepEqual(workspace.files, [path, "index.js"]);
  assert.equal(state.started, 0);
  const authorizations: string[] = [];
  const grant = async (until: AbortSignal) => {
    authorizations.push("authorized");
    return deps.catalog.current(repo, until); // Nested RPC during the reverse authorization.
  };
  const first = deps.ollama(file, grant);
  assert.equal(first.billing, "offline");
  const proposal = await first.run(input());
  assert.ok(proposal.kind === "replacement");
  assert.deepEqual(authorizations, ["authorized"]);
  assert.equal(state.prompts, 1);
  const request = trace.find(e => e.method === "tools.model")!;
  assert.doesNotMatch(JSON.stringify(request.body), /Original title|password|token|argv|env/);
  const auth = trace.find(e => e.method === "tools.authorize")!;
  await assert.rejects(remote.handle(auth.method, auth.body, signal), failure);
  await assert.rejects(local.handle(request.method, request.body, signal), failure);
  await assert.rejects(async () => workspace.commit(repo.sha, path, "foreign"), failure);
  const head = await workspace.commit(repo.sha, path, proposal.text);
  assert.equal((await workspace.review(head)).baseSha, repo.sha);
  await assert.rejects(async () => workspace.commit(repo.sha, path, proposal.text), failure);
  const follow = { ...file, source: await workspace.read(path) };
  const next = deps.kiro(follow, grant);
  assert.equal(next.billing, "included");
  const second = await next.run(input("kiro-cli", head));
  assert.ok(second.kind === "replacement");
  assert.notEqual(await workspace.commit(head, path, second.text), head);
  assert.equal(state.commits, 2);
  assert.equal(state.prompts, 2);
  assert.ok(trace.every(e => e.method.startsWith("tools.")));
  await workspace.close();
  await assert.rejects(async () => workspace.read(path), failure);
  assert.equal(state.closed, 1);
});

test("the local bridge denies non-catalog Git, unlisted paths, forged commits, executables and extra fields", async t => {
  const { deps, state, local, trace, workspace } = await setup();
  t.after(local.close);
  const read = trace.find(e => e.method === "tools.read")!.body as Record<string, unknown>;
  for (const [method, body] of [
    ["tools.exec", { command: "ignored" }], ["tools.list", { names: ["other/project"] }],
    ["tools.open", { ...repo, name: "other/project" }], ["tools.open", { ...repo, canPush: true }],
    ["tools.current", { ...repo, ownerId: "18" }], ["tools.read", { ...read, sha: "f".repeat(40) }],
    ["tools.read", { ...read, repoId: 55 }], ["tools.read", { ...read, path: "../README.md" }],
    ["tools.read", { ...read, path: "index.js" }], ["tools.read", { ...read, id: "unknown" }],
    ["tools.read", { ...read, token: "private diagnostic" }], ["tools.commit", { ...read, digest: "0".repeat(64) }],
    ["tools.model", { ...read, argv: ["arbitrary"], env: {} }], ["tools.close", { id: read.id, extra: true }],
  ] as const) await assert.rejects(local.handle(method, body, signal), failure);
  assert.equal(state.opens, 1);
  assert.equal(state.started, 0);
  assert.equal(state.commits, 0);
  await assert.rejects(deps.check(repo.sha, path, original, signal), /Flowers/);
  await workspace.close();
  await assert.rejects(local.handle("tools.read", read, signal), failure);
});

test("off-by-default Kiro, stale source, stale SHA and missing or altered authorization cannot prompt", async t => {
  const { deps, local, state, file } = await setup();
  t.after(local.close);
  await assert.rejects(deps.kiro(file, allowed).run(input("kiro-cli")), failure);
  await assert.rejects(deps.ollama({ ...file, source: "other" }, allowed).run(input()), failure);
  await assert.rejects(deps.ollama({ ...file, workspace: { ...file.workspace } }, allowed).run(input()), failure);
  await assert.rejects(deps.ollama(file, allowed).run(input("ollama", "f".repeat(40))), failure);
  await assert.rejects(deps.ollama(file, allowed).run({ ...input(), deadline: 1 }), failure);
  state.source = "changed after read";
  await assert.rejects(deps.ollama(file, allowed).run(input()), failure);
  assert.equal(state.started, 0);
  state.source = original;
  state.tamper = true;
  await assert.rejects(deps.ollama(file, allowed).run(input()), failure);
  assert.equal(state.prompts, 0);
});

test("no verified proposal survives denied, absent or throwing authorization, or sensitive output", async t => {
  for (const mode of ["deny", "throw", "skip", "leak", "revoked", "wrongFile"]) {
    const { deps, state, local, file } = await setup(true);
    t.after(local.close);
    state.skip = mode === "skip";
    state.leak = mode === "leak";
    state.permitted = mode !== "revoked";
    if (mode === "wrongFile") {
      state.wrongFile = true;
      file.source = await file.workspace.read(path);
    }
    const driver = deps.kiro(file, async () => {
      if (mode === "throw") throw Error("private diagnostic");
      return mode !== "deny";
    });
    await assert.rejects(driver.run(input("kiro-cli")), failure);
    assert.equal(state.prompts, mode === "leak" ? 1 : 0);
    assert.equal(state.commits, 0);
  }
});

test("cancellation and disconnect stop a pending local driver and release every checkout", async () => {
  for (const mode of ["run", "disconnect", "close"]) {
    const { local, deps, state, file, stop, entered } = await setup();
    state.pause = true;
    const run = new AbortController();
    const driver = deps.ollama(file, allowed);
    const pending = driver.run({ ...input(), signal: run.signal });
    const active = await entered.promise;
    await assert.rejects(driver.run(input()), failure);
    if (mode === "run") run.abort();
    if (mode === "disconnect") stop.abort();
    if (mode === "close") await local.close();
    await assert.rejects(pending, failure);
    assert.ok(active.aborted);
    assert.equal(state.started, 1);
    await local.close();
    assert.equal(state.closed, 1);
    await assert.rejects(local.handle("tools.list", {}, signal), failure);
  }
});

test("closing a cancelled framed request waits for local driver cleanup before releasing Git", async t => {
  const cleanup = Promise.withResolvers<void>();
  const { local, deps, state, file, stop, entered, workspace } = await setup(false, true, cleanup.promise);
  t.after(async () => { cleanup.resolve(); stop.abort(); await local.close(); });
  state.pause = true;
  const run = new AbortController();
  const pending = deps.ollama(file, allowed).run({ ...input(), signal: run.signal });
  const driver = await entered.promise;
  run.abort();
  await assert.rejects(pending, failure);
  const closing = workspace.close();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(driver.aborted);
  assert.equal(state.closed, 0);
  cleanup.resolve();
  await closing;
  assert.equal(state.closed, 1);
});

test("the bridge bounds live Git workspaces and terminates the session after access is lost", async () => {
  const { local, deps, state } = await setup();
  for (let i = 1; i < 20; i++) await deps.open(repo, signal);
  await assert.rejects(deps.open(repo, signal), failure);
  assert.equal(state.opens, 20);
  state.permitted = false;
  assert.equal(await deps.catalog.current(repo, signal), false);
  state.permitted = true;
  assert.equal(await deps.catalog.current(repo, signal), false);
  await local.close();
  assert.equal(state.closed, 20);
});

const dummy = "gho_" + "X".repeat(36);
async function prepared(t: TestContext, host = true, canPush = true) {
  const events = { submissions: 0, credentials: 0, verified: 0, malformed: false, loseResponse: false };
  const publisher: Publisher = {
    async credential(actor) { assert.equal(actor, repo.ownerId); events.credentials++; return dummy; },
    async submit(options, expected, ticket, actor, until) {
      events.submissions++;
      assert.equal(ticket, "publish-" + expected.runId);
      assert.equal(options.workspace.review(expected.sha).headSha, expected.sha);
      await assert.rejects(options.credential(actor, until));
      assert.equal(await options.consumePublication(ticket, "other", until), undefined);
      const approval = await options.consumePublication(ticket, actor, until);
      assert.deepEqual(approval, { action: "publish-draft", draft: expected });
      assert.equal(await options.consumePublication(ticket, actor, until), undefined);
      assert.equal(await options.credential(actor, until), dummy);
      await assert.rejects(options.credential(actor, until));
      // Same checks as submitGitHub immediately before the push, between writes and just before the POST.
      for (let pass = 0; pass < 3; pass++) {
        assert.equal(await options.checks.canWrite(expected), true);
        const row = await options.checks.current(expected);
        assert.ok(row && matches(expected, row));
      }
      if (events.loseResponse) throw Error(dummy);
      return { status: "created", head: approvedRefs(expected).head, number: 123,
        ...(events.malformed && { raw: dummy }) };
    },
  };
  const all = await setup(false, true, undefined, host ? publisher : undefined, true, canPush);
  const { deps, file, workspace, pinned, local, stop } = all;
  t.after(async () => { stop.abort(); await local.close(); });
  const edit = await deps.ollama(file, allowed).run(input());
  assert.ok(edit.kind === "replacement");
  const sha = await workspace.commit(repo.sha, path, edit.text);
  const draft: Draft = { ownerId: repo.ownerId, repoId: repo.id, repo: repo.name, branch: repo.branch, baseSha: repo.sha,
    sha, taskId: "task-1", runId: "run-1", attempt: 1, ciRunId: "ci-1", ciJobId: "job-1", tests: 2, workflowSha };
  const checks: Checks = {
    async canWrite(value) {
      assert.deepEqual(value, draft);
      return deps.catalog.current(pinned, signal);
    },
    async current(value) {
      assert.deepEqual(value, draft);
      const parent = await workspace.review(sha); // Real nested RPC while publication is reserved.
      events.verified++;
      return {
        run: { ...draft, state: "succeeded" }, headSha: parent.headSha, target: draft,
        ci: { sha, runId: draft.ciRunId, jobId: draft.ciJobId, workflowSha, tests: 2, passed: 2, conclusion: "success", exit: 0 },
      };
    },
  };
  return { ...all, events, checks, draft, head: approvedRefs(draft).head,
    publish: (s = signal) => deps.publish!(workspace, draft, checks, s) };
}

test("an opt-in host publishes once, checks the active run and Git through framed RPC, and never sends the credential",
  { timeout: 5000 }, async t => {
    const { publish, head, events, trace, local, remote } = await prepared(t);
    const first = publish();
    assert.deepEqual(await publish(), { status: "denied" });
    assert.deepEqual(await first, { status: "created", head, number: 123 });
    assert.deepEqual(await publish(), { status: "denied" });
    const sent = trace.find(x => x.method === "tools.publish")!, reverse = trace.find(x => x.method === "tools.verifyPublication")!;
    await assert.rejects(local.handle(sent.method, sent.body, signal), failure);
    await assert.rejects(remote.handle(reverse.method, reverse.body, signal), failure);
    assert.equal(events.submissions, 1);
    assert.equal(events.credentials, 1);
    assert.equal(events.verified, 4);
    assert.doesNotMatch(JSON.stringify(trace), /gho_|credential|Authorization|Original title/);
  });

test("neither a missing host capability, a read-only workspace nor another target can enable publication", async t => {
  const ordinary = await setup();
  t.after(ordinary.local.close);
  assert.equal(ordinary.deps.publish, undefined);
  const off = await prepared(t, false);
  assert.deepEqual(await off.publish(), { status: "draft_unknown", head: off.head });
  assert.equal(off.events.credentials, 0);
  const readOnly = await prepared(t, true, false);
  await assert.rejects(readOnly.publish(), failure);
  const { draft, workspace, checks, deps, events } = await prepared(t);
  for (const bad of [{ ownerId: "18" }, { repoId: 7 }, { repo: "other/project" }, { branch: "other" },
    { sha: repo.sha }, { baseSha: "f".repeat(40) }, { workflowSha: "a".repeat(40) }, { tests: 3 }, { attempt: 2 }]) {
    await assert.rejects(deps.publish!(workspace, { ...draft, ...bad }, checks, signal), failure);
  }
  assert.equal(events.submissions, 0);
});

test("tampering, stale CI and revocation before authorization never read a credential", { timeout: 5000 }, async t => {
  for (const reason of ["proof", "ci", "permission", "host"]) {
    const { checks, publish, state, events } = await prepared(t);
    if (reason === "proof") state.tamperPublication = true;
    if (reason === "permission") checks.canWrite = async () => false;
    if (reason === "host") state.permitted = false;
    if (reason === "ci") {
      const original = checks.current;
      checks.current = async d => {
        const now = (await original(d))!;
        now.ci.jobId = "other";
        return now;
      };
    }
    assert.notEqual((await publish()).status, "created");
    assert.equal(events.credentials, 0);
  }
});

test("a lost or invalid acknowledgment and cancellation cannot be replayed or leak diagnostics", { timeout: 5000 }, async t => {
  for (const reason of ["response", "extra", "cancel"]) {
    const { events, head, publish, checks, trace } = await prepared(t);
    events.loseResponse = reason === "response";
    events.malformed = reason === "extra";
    const stop = new AbortController();
    if (reason === "cancel") {
      const read = checks.current;
      checks.current = async d => {
        const result = await read(d);
        if (events.verified === 2) stop.abort(Error(dummy));
        return result;
      };
    }
    assert.deepEqual(await publish(stop.signal), { status: "draft_unknown", head });
    assert.deepEqual(await publish(), { status: "denied" });
    assert.equal(events.submissions, 1);
    assert.equal(events.credentials, 1);
    assert.ok(!JSON.stringify(trace).includes(dummy));
  }
});
