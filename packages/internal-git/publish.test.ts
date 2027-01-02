import assert from "node:assert/strict";
import { test } from "node:test";
import { submitGitHub } from "./publish.ts";

type Options = Parameters<typeof submitGitHub>[0];
const draft = {
  ownerId: "17", taskId: "task", runId: "run", attempt: 1, sha: "a".repeat(40), repoId: 42,
  repo: "lab/sample", branch: "main", baseSha: "b".repeat(40),
  ciRunId: "check", ciJobId: "job", workflowSha: "c".repeat(40), tests: 4,
};
const token = "gho_" + "X".repeat(36);
function setup() {
  const events: string[] = [];
  const fail = () => { throw Error(); };
  const opts: Options = {
    workspace: { files: [], read: fail, commit: fail, close: fail, review: fail },
    checks: { canWrite: fail, current: fail },
    async consumePublication() { events.push("consume"); return { action: "publish-draft", draft }; },
    async credential() { events.push("credential"); return token; },
  };
  const stop = new AbortController();
  return { events, opts, stop, submit: (actor = draft.ownerId) => submitGitHub(opts, draft, "ok", actor, stop.signal) };
}

test("no credential lookup for local acknowledgment, mismatched checks, cancellation or another user", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => { throw Error(); });
  for (const mode of ["actor", "cancel", "ack", "wrong-ci", "wrong-task", "missing"]) {
    const { opts, events, stop, submit } = setup();
    opts.consumePublication = async () => {
      if (mode === "cancel") stop.abort();
      if (mode === "missing") return;
      if (mode === "ack") return draft as unknown as { action: "publish-draft"; draft: typeof draft };
      return { action: "publish-draft", draft: { ...draft, ...(mode === "wrong-ci" && { ciJobId: "other" }),
        ...(mode === "wrong-task" && { taskId: "other" }) } };
    };
    assert.equal((await submit(mode === "actor" ? "18" : undefined)).status, mode === "cancel" ? "cancelled" : "denied");
    assert.deepEqual(events, []);
  }
  assert.equal(network.mock.callCount(), 0);
});

test("a missing user credential cannot reach the network or expose the provider diagnostic", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => { throw Error(); });
  for (const secret of ["", "ghp_" + "X".repeat(36), token + "\n", undefined]) {
    const { opts, submit } = setup();
    opts.credential = async () => { if (!secret) throw Error(token); return secret; };
    assert.deepEqual(await submit(), { status: "denied" });
  }
  assert.equal(network.mock.callCount(), 0);
});

test("fixed-origin GitHub requests reject redirects, wrong status, malformed or oversized data without replay", async t => {
  const responses = [
    Response.redirect("https://example.invalid/"),
    Response.json({}, { status: 201 }), new Response("{}"),
    new Response(Uint8Array.of(255), { headers: { "Content-Type": "application/json" } }),
    Response.json({ login: "x".repeat(512 * 1024) }),
  ];
  let response: Response;
  const fetch = t.mock.method(globalThis, "fetch", async () => response);
  for (const next of responses) {
    const { events, submit } = setup();
    response = next;
    const before = fetch.mock.callCount();
    const result = await submit();
    assert.equal(result.status, "denied");
    assert.deepEqual(events, ["consume", "credential"]);
    assert.equal(fetch.mock.callCount(), before + 1);
    const [url, options] = fetch.mock.calls.at(-1)!.arguments;
    assert.equal(url, "https://api.github.com/user");
    assert.equal(options?.redirect, "error");
    assert.equal(options?.method, "GET");
    assert.equal(options?.credentials, "omit");
    assert.ok(options?.signal);
    assert.equal(new Headers(options?.headers).get("Authorization"), "Bearer " + token);
    assert.ok(!JSON.stringify(result).includes(token));
  }
});
