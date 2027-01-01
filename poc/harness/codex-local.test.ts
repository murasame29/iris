import assert from "node:assert/strict";
import { test } from "node:test";
import { exactEdit, localInference, prompt } from "./codex-local.ts";
import { fixture } from "../identity/github.ts";

const fixed = fixture.replace("a - b", "a + b");
const name = "qwen2.5vl:3b";
const digest = "fb90415cde1ef08aa669ae74b082d49b158729b6db1ab183c941417d507e71a1";
const tag = { name, digest };
const delta = { type: "response.output_text.delta", delta: fixed };
const response = { status: "completed", model: name, usage: { total_tokens: 96 },
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: fixed }] }] };
const done = { type: "response.completed", response };
function stream(...events: { type: string; [key: string]: unknown }[]) {
  return events.map((e, sequence_number) =>
    "event: " + e.type + "\ndata: " + JSON.stringify({ ...e, sequence_number }) + "\n\n").join("");
}

test("only the exact edit is accepted, with optional code fences", () => {
  assert.ok(prompt.endsWith(fixture));
  for (const answer of [fixed, fixed.trimEnd(), "```javascript\n" + fixed + "```\n", "```js\n" + fixed + "```"]) {
    assert.equal(exactEdit(answer), fixed);
  }
  for (const answer of [fixture, fixed + "\n", fixed + "// extra", "explanation\n" + fixed, {}, null]) {
    assert.throws(() => exactEdit(answer), /Unexpected local model edit/);
  }
});

test("the bridge rebuilds a single fixed, credential-free request to a pinned loopback model", async () => {
  let calls = 0;
  const raw = stream(delta, done);
  const result = await localInference(prompt, async (url, options) => {
    assert.equal(options?.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    if (++calls === 1) {
      assert.equal(url, "http://127.0.0.1:11434/api/tags");
      assert.equal(options.headers, undefined);
      return Response.json({ models: [tag] });
    }
    assert.equal(url, "http://127.0.0.1:11434/v1/responses");
    assert.equal(options.method, "POST");
    assert.deepEqual(options.headers, { "Content-Type": "application/json" });
    assert.deepEqual(JSON.parse(String(options.body)), {
      model: name, input: prompt, temperature: 0, max_output_tokens: 90, stream: true,
    });
    return new Response(raw);
  });
  assert.deepEqual(result, { response: Buffer.from(raw).toString("base64"), candidate: fixed, tokens: 96 });
  assert.equal(calls, 2);
});

test("extra data, redirects, model changes, duplicate names and missing models prevent inference", async () => {
  await assert.rejects(localInference(prompt + "secret", async () => assert.fail()), /Only the pinned/);
  for (const tags of [Response.redirect("https://example.org"), ...[
    [], [tag, tag], [{ name: name + "-cloud", digest }], [{ name, digest: "wrong" }],
  ].map(models => Response.json({ models }))]) {
    let calls = 0;
    await assert.rejects(localInference(prompt, async () => { calls++; return tags; }));
    assert.equal(calls, 1);
  }
});

test("malformed, inconsistent or oversized replies, tools and model errors never trigger a retry", async () => {
  const end = (changes: object) => ({ ...done, response: { ...response, ...changes } });
  for (const raw of [stream(delta), stream(delta, done, done), stream(delta, end({ usage: {} })),
    stream(delta, end({ model: "other" })), stream(delta, end({ status: "incomplete" })),
    stream(delta, end({ output: [...response.output, { type: "function_call" }] })),
    stream({ ...delta, delta: fixture }, done), stream({ type: "response.function_call_arguments.delta" }, delta, done),
    "data: {bad}\n\n" + stream(delta, done), "x".repeat(262145)]) {
    let calls = 0;
    await assert.rejects(localInference(prompt, async () =>
      ++calls === 1 ? Response.json({ models: [tag] }) : new Response(raw)));
    assert.equal(calls, 2);
  }
});

test("aborting after tag verification prevents the local inference request", async () => {
  const stop = new AbortController();
  let calls = 0;
  await assert.rejects(localInference(prompt, async (_url, options) => {
    calls++;
    stop.abort();
    assert.equal(options?.signal?.aborted, true);
    return Response.json({ models: [tag] });
  }, stop.signal), { name: "AbortError" });
  assert.equal(calls, 1);
});
