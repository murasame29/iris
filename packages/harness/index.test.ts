import assert from "node:assert/strict";
import { test } from "node:test";
import { createHarnesses, harnessIds, isHarnessId, isHarnessRequest, type Driver, type Execution,
  type HarnessId, type Input, type Phase, type Proposal } from "./index.ts";

const instruction = "加算関数を直してください。";
const request = (harness: HarnessId = "codex-acp", signal = new AbortController().signal): Execution =>
  ({ request: { harness, instruction }, signal, sha: "a".repeat(40), sandboxUid: "sandbox-A", deadline: Date.now() + 60_000 });
const hooks = { current: async () => true, accept: async () => true };
const answer: Proposal = { kind: "replacement", text: "a + b" };
const offline: Driver = { billing: "offline", run: async () => answer };

test("the manager snapshots allowed drivers, omits raw outputs and never falls back", async () => {
  const phases: Phase[] = [];
  const calls: HarnessId[] = [];
  const drivers = Object.fromEntries(harnessIds.map(id => [id, {
    billing: "offline", async run(input: Input) {
      assert.ok(Object.isFrozen(input));
      assert.equal(input.harness, id);
      assert.equal(input.instruction, instruction);
      assert.equal(input.sandboxUid, "sandbox-A");
      calls.push(id);
      if (id === "kiro-crew") { input.reviewing(); input.reviewing(); }
      return answer;
    },
  }]));
  const registry = createHarnesses(drivers);
  delete drivers["kiro-cli"];
  assert.deepEqual(registry.enabled, harnessIds);
  for (const id of harnessIds) {
    const input = request(id);
    const result = registry.dispatch(input, { ...hooks, progress: phase => phases.push(phase),
      accept: async change => { assert.ok(Object.isFrozen(change)); assert.deepEqual(change, answer); return true; } });
    input.request.harness = "kiro-crew";
    input.request.instruction = "unexpected";
    assert.equal(await result, "accepted");
  }
  assert.deepEqual(calls, harnessIds);
  assert.deepEqual(phases, ["starting", "editing", "verifying", "starting", "editing", "verifying",
    "starting", "editing", "reviewing", "verifying", "starting", "editing", "verifying"]);
  assert.equal(await createHarnesses({ "kiro-cli": offline }).dispatch(request(), hooks), "unavailable");
});

test("invalid requests, UID, SHA, extra keys and oversized multibyte text never reach drivers", async () => {
  assert.equal(isHarnessId("toString"), false);
  const ok = request().request;
  assert.ok(isHarnessRequest({ ...ok, instruction: "a".repeat(8192) }));
  for (const value of [null, {}, [], { ...ok, harness: "__proto__" }, { ...ok, command: "whoami" },
    ...["\0", "  \n ", "\udfff", "あ".repeat(2731), 5].map(instruction => ({ ...ok, instruction }))]) {
    assert.equal(isHarnessRequest(value), false);
  }
  const registry = createHarnesses({ "codex-acp": { ...offline, run: async () => assert.fail() } });
  for (const change of [{ sandboxUid: "" }, { sha: "main" }, { deadline: NaN }, { sandboxUid: "/x" }]) {
    assert.equal(await registry.dispatch({ ...request(), ...change }, hooks), "denied");
  }
});

test("an included-credit driver requires one explicit grant and current access on both sides", async () => {
  let starts = 0, grants = 0;
  const registry = createHarnesses({ "kiro-cli": { billing: "included",
    async run() { starts++; return { kind: "workspace" }; } } });
  const invoke = (current = hooks.current, permit = true) => registry.dispatch(request("kiro-cli"), {
    ...hooks, current, grantIncluded: async () => { grants++; return permit; },
  });
  assert.equal(await registry.dispatch(request("kiro-cli"), hooks), "denied");
  assert.equal(await invoke(hooks.current, false), "denied");
  let access = true;
  assert.equal(await invoke(async () => { const result = access; access = false; return result; }), "denied");
  assert.equal(starts, 0);
  assert.equal(await invoke(), "accepted");
  assert.equal(starts, 1);
  assert.equal(grants, 3);
});

test("driver errors, invalid proposals and access loss cannot be published or trigger retries", async () => {
  let accepted = 0;
  const accept = async () => { accepted++; return true; };
  for (const proposal of [{ ...answer, raw: "secret" }, { kind: "replace" }, { kind: "replacement", text: "\0" },
    { kind: "replacement", text: "a".repeat(262145) }, null]) {
    const registry = createHarnesses({ "codex-acp": { ...offline, run: async () => proposal as Proposal } });
    assert.equal(await registry.dispatch(request(), { ...hooks, accept }), "failed");
  }
  let calls = 0;
  const registry = createHarnesses({ "codex-acp": { ...offline, run() { calls++; throw Error("test-secret"); } } });
  assert.equal(await registry.dispatch(request(), { ...hooks, accept }), "failed");
  assert.equal(calls, 1);
  const valid = createHarnesses({ "codex-acp": offline });
  let grants = 1;
  assert.equal(await valid.dispatch(request(), { current: async () => grants-- > 0, accept }), "denied");
  assert.equal(accepted, 0);
  grants = 2;
  assert.equal(await valid.dispatch(request(), { current: async () => grants-- > 0, accept }), "denied");
  assert.equal(accepted, 1);
  assert.equal(await valid.dispatch(request(), { ...hooks, accept: async () => false }), "failed");
});

test("abort and deadline interrupt stuck drivers and close late progress", async () => {
  for (const expire of [true, false]) {
    const started = Promise.withResolvers<Input>();
    const phases: Phase[] = [];
    const manager = createHarnesses({ "codex-acp": { ...offline, async run(input) {
      started.resolve(input);
      return new Promise<never>(() => {});
    } } });
    const stop = new AbortController();
    const call = request("codex-acp", stop.signal);
    if (expire) call.deadline = Date.now() + 100;
    const pending = manager.dispatch(call, { ...hooks, progress: phase => phases.push(phase) });
    const input = await started.promise;
    if (!expire) stop.abort();
    assert.equal(await pending, expire ? "expired" : "cancelled");
    assert.ok(input.signal.aborted);
    input.reviewing();
    assert.deepEqual(phases, ["starting", "editing"]);
  }
});
