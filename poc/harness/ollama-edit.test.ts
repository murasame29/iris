import assert from "node:assert/strict";
import { test } from "node:test";
import { createHarnesses, type Input } from "../../packages/harness/index.ts";
import { editPrompt } from "./kiro-edit.ts";
import { ollamaEditor } from "./ollama-edit.ts";

const file = { path: "docs/readme.md", source: "# Old heading\nExisting text.\n" };
const tag = { name: "qwen2.5vl:3b", digest: "fb90415cde1ef08aa669ae74b082d49b158729b6db1ab183c941417d507e71a1" };
const reply = { model: tag.name, done: true, done_reason: "stop", response: '{"before":"Old","after":"New"}' };
const valid = () => Response.json({ models: [tag] });
const denied = { message: "Local edit unavailable" };
const allowed = async () => true;
const input = (): Input => ({
  harness: "ollama", instruction: "Rename the heading", sandboxUid: "sandbox-1", sha: "a".repeat(40),
  deadline: Date.now() + 5000, signal: new AbortController().signal, reviewing() {},
});

test("one local generation follows digest verification and a fresh permission check", async () => {
  const run = input();
  const events: unknown[] = [];
  const driver = ollamaEditor(file, async signal => {
    events.push(["authorize", signal === run.signal]);
    return true;
  }, async (url, options) => {
    events.push([url, options?.body ? { ...options, body: JSON.parse(String(options.body)) } : options]);
    return events.length === 1 ? valid() : Response.json(reply);
  });
  assert.equal(driver.billing, "offline");
  assert.deepEqual(await driver.run(run), { kind: "replacement", text: file.source.replace("Old", "New") });
  const options = { redirect: "error", signal: run.signal };
  assert.deepEqual(events, [
    ["http://127.0.0.1:11434/api/tags", options], ["authorize", true],
    ["http://127.0.0.1:11434/api/generate", {
      ...options, method: "POST", headers: { "Content-Type": "application/json" },
      body: { model: tag.name, prompt: editPrompt(file, run.instruction), stream: false,
        format: { type: "object", properties: { before: { type: "string" }, after: { type: "string" } },
          required: ["before", "after"], additionalProperties: false },
        options: { temperature: 0, num_ctx: 8192, num_predict: 1024 } },
    }],
  ]);
});

test("wrong harness, expired runs, invalid paths and over-budget escaped prompts never reach fetch", async () => {
  let calls = 0;
  const send = async () => { calls++; return valid(); };
  const driver = ollamaEditor(file, allowed, send);
  for (const patch of [{ harness: "kiro-cli" as const }, { signal: AbortSignal.abort() }, { deadline: Date.now() - 1 }]) {
    await assert.rejects(driver.run({ ...input(), ...patch }), denied);
  }
  for (const patch of [{ path: "../other.txt" }, { source: "あ".repeat(4700) }, { source: '"'.repeat(7000) }]) {
    await assert.rejects(ollamaEditor({ ...file, ...patch }, allowed, send).run(input()), denied);
  }
  assert.equal(calls, 0);
});

test("missing, replaced or ambiguous local models prevent authorization and inference", async () => {
  for (const models of [[], [tag, tag], [{ ...tag, name: "other" }], [{ ...tag, digest: "0".repeat(64) }], null]) {
    const calls: string[] = [];
    const driver = ollamaEditor(file, async () => { calls.push("authorize"); return true; }, async url => {
      calls.push(String(url));
      return Response.json({ models });
    });
    await assert.rejects(driver.run(input()), denied);
    assert.deepEqual(calls, ["http://127.0.0.1:11434/api/tags"]);
  }
});

test("denial, authorization errors and cancellation before or during generation discard all proposals", async () => {
  for (const stage of ["deny", "error", "tags", "authorization", "generation"]) {
    const stop = new AbortController();
    let sends = 0, checks = 0;
    const driver = ollamaEditor(file, async () => {
      checks++;
      if (stage === "error") throw Error("dummy-secret");
      if (stage === "authorization") stop.abort();
      return stage !== "deny";
    }, async () => {
      sends++;
      if (stage === (sends === 1 ? "tags" : "generation")) stop.abort();
      return sends === 1 ? valid() : Response.json(reply);
    });
    await assert.rejects(driver.run({ ...input(), signal: stop.signal }), denied);
    assert.equal(checks, stage === "tags" ? 0 : 1);
    assert.equal(sends, stage === "generation" ? 2 : 1);
  }
});

test("dispatch cancellation propagates into a pending generation and prevents acceptance", async () => {
  const stop = new AbortController();
  const pending = Promise.withResolvers<AbortSignal>();
  let accepted = false;
  const driver = ollamaEditor(file, allowed, async (url, options) => {
    if (String(url).endsWith("/api/tags")) return valid();
    const signal = options!.signal!;
    pending.resolve(signal);
    return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(Error("private"))));
  });
  const run = input();
  const result = createHarnesses({ ollama: driver }).dispatch({
    ...run, request: { harness: "ollama", instruction: run.instruction }, signal: stop.signal,
  }, { current: allowed, accept: async () => (accepted = true) });
  const signal = await pending.promise;
  stop.abort();
  assert.equal(await result, "cancelled");
  assert.equal(signal.aborted, true);
  assert.equal(accepted, false);
});

test("an invalid HTTP response or generation never triggers a retry or exposes raw content", async () => {
  const redirected = Object.defineProperty(Response.json(reply), "redirected", { value: true });
  const oversized = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(JSON.stringify(reply)));
      controller.enqueue(Buffer.alloc(96 * 1024, 32));
      controller.close();
    },
  }));
  for (const response of [redirected, oversized, new Response(null), new Response("dummy-secret", { status: 503 }),
    new Response("dummy-secret"), new Response(new Uint8Array([0xff])),
    ...[{ model: "other" }, { done: false }, { done_reason: "length" }, { error: "dummy-secret" },
      { tool_calls: [{}] }, { response: {} }, { response: "dummy-secret" },
      { response: '{"before":"Old","after":"Old"}' }, { response: '{"before":"Old","after":"New","extra":true}' },
    ].map(patch => Response.json({ ...reply, ...patch }))]) {
    let calls = 0;
    const driver = ollamaEditor(file, allowed, async () => ++calls === 1 ? valid() : response);
    await assert.rejects(driver.run(input()), denied);
    assert.equal(calls, 2);
  }
});
