import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { checkEgress, stageBinaries, type Inside } from "./kiro-pod.ts";
import { prepareWorkspace, readSource, verifyWorkspace, writeSource } from "./kiro-fixture.ts";

const model = "qwen2.5vl:3b";
const digest = "fb90415cde1ef08aa669ae74b082d49b158729b6db1ab183c941417d507e71a1";
export const prompt = "Two addition tests failed. Correct only the arithmetic operator. Preserve all indentation and line breaks. Reply with just the complete JavaScript source, without Markdown, explanation or any tool calls. The client will run both tests.\nexport function add(a, b) {\n  return a - b;\n}\n";
const endpoint = "http://127.0.0.1:11434";
const original = prompt.slice(prompt.indexOf("export function"));
const fixed = original.replace("a - b", "a + b");

export function exactEdit(text: unknown): string {
  if (typeof text === "string") {
    const value = text.endsWith("\n") ? text.slice(0, -1) : text;
    for (const wrapper of ["", "javascript", "js"]) {
      if (value === "```" + wrapper + "\n" + fixed + "```") return value.slice(4 + wrapper.length, -3);
    }
    if (value + "\n" === fixed) return value + "\n";
  }
  throw Error("Unexpected local model edit");
}

function parse(text: string) {
  try { return JSON.parse(text); } catch { throw Error("Invalid local provider or worker response"); }
}

async function limited(response: Response) {
  if (!response.ok || !response.body) throw Error("Local Ollama response unavailable");
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.length) > 256 * 1024) throw Error("Local Ollama response too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function localInference(input: unknown, send = fetch, parent?: AbortSignal) {
  assert.ok(input === prompt, "Only the pinned fixture prompt may leave the Pod");
  const timeout = AbortSignal.timeout(60_000);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  signal.throwIfAborted();
  const options = { redirect: "error" as const, signal };
  const tags = parse(await limited(await send(endpoint + "/api/tags", options)));
  const available = tags.models.filter((item: { name: string }) => item.name === model);
  assert.ok(available.length === 1 && available[0].digest === digest, "Pinned local Ollama model required");
  signal.throwIfAborted();
  const raw = await limited(await send(endpoint + "/v1/responses", {
    ...options, method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, stream: true, input, temperature: 0, max_output_tokens: 90 }),
  }));
  const allowed = new Set(["response.created", "response.in_progress", "response.output_item.added",
    "response.content_part.added", "response.output_text.delta", "response.output_text.done",
    "response.content_part.done", "response.output_item.done", "response.completed"]);
  const events = raw.trimEnd().split("\n\n").map((entry, sequence) => {
    const lines = entry.split("\n");
    assert.ok(lines.length === 2 && lines[1].startsWith("data: "), "Invalid local event");
    const event = parse(lines[1].slice(6));
    assert.ok(allowed.has(event.type) && lines[0] === "event: " + event.type && event.sequence_number === sequence
      && (!event.item || (event.item.type === "message" && event.item.role === "assistant"))
      && (!event.part || event.part.type === "output_text"), "Only assistant text is supported");
    return event;
  });
  const last = events.at(-1);
  assert.ok(last?.type === "response.completed" && last.response?.status === "completed"
    && last.response.model === model && events.filter(e => e.type === "response.completed").length === 1);
  const tokens = last.response.usage?.total_tokens;
  assert.ok(Number.isSafeInteger(tokens) && tokens > 0);
  const content = events.filter(e => e.type === "response.output_text.delta").map(e => e.delta).join("");
  const [item] = last.response.output;
  assert.ok(last.response.output.length === 1 && item.type === "message" && item.role === "assistant"
    && item.content.length === 1 && item.content[0].type === "output_text" && item.content[0].text === content,
    "Local stream and final text differ");
  const candidate = exactEdit(content);
  return { response: Buffer.from(raw).toString("base64"), candidate, tokens: Number(tokens) };
}

// The Pod sees a one-shot loopback provider. The host owns the Ollama endpoint
// and forwards only a fixed prompt; no arbitrary URL, headers, tools or files.
export async function checkCodex(inside: Inside, ip: string, start: (args: string[]) => ChildProcessWithoutNullStreams,
  gitea?: { acp: string; signal?: AbortSignal; deadline?: number }, cancel = false) {
  const active = () => {
    gitea?.signal?.throwIfAborted();
    if (gitea?.deadline !== undefined && Date.now() >= gitea.deadline) throw Error("Codex deadline expired");
  };
  active();
  assert.ok(!(gitea && cancel));
  if (gitea) checkEgress(inside, ip, 3000); // Repeat the control check for the E2E editor.
  checkEgress(inside, ip, gitea ? 3000 : 8080);
  await stageBinaries(inside, "codex", gitea?.acp);
  active();
  const base = prepareWorkspace(inside);
  console.log({ ...base, adapter: "codex-acp 2.16.1", codex: "0.178.0", model });
  const script = readFileSync(new URL("./codex-worker.mjs", import.meta.url), "utf8");
  const started = performance.now();
  if (cancel) {
    // No host provider is attached in this mode, even for unexpected Pod output.
    const record = parse(inside(["node", "--input-type=module", "-e", script, "--", "--cancel"]));
    assert.ok(record.event === "cancelled" && Number.isSafeInteger(record.rejected) && record.rejected >= 0);
    assert.ok(readSource(inside) === original, "Unexpected edit after cancellation");
    console.log({ protocol: 1, state: "cancelled", modelCalls: 0, prompts: 1, unchanged: true,
      elapsedMs: Math.round(performance.now() - started) });
    return;
  }
  active();
  const worker = start(["node", "--input-type=module", "-e", script]);
  const closed = once(worker, "close");
  worker.stderr.resume();
  worker.stdin.on("error", () => worker.kill());
  const stop = () => { worker.kill("SIGKILL"); };
  gitea?.signal?.addEventListener("abort", stop, { once: true });
  const timeout = setTimeout(stop, 110_000);
  let inference: Awaited<ReturnType<typeof localInference>> | undefined;
  let completed: { source: string; rejected: number } | undefined;
  try {
    for await (const line of createInterface({ input: worker.stdout })) {
      if (completed || line.length > 4096) throw Error("Unexpected adapter message");
      const record = parse(line);
      if (!inference && record.event === "infer") {
        active();
        inference = await localInference(record.prompt, fetch, gitea?.signal);
        active();
        worker.stdin.end(inference.response + "\n");
      } else if (inference && record.event === "completed" && Number.isSafeInteger(record.rejected) && record.rejected >= 0) {
        const source = exactEdit(record.answer);
        assert.ok(source === inference.candidate, "Provider and ACP answers differ");
        completed = { source, rejected: record.rejected };
      } else throw Error("Invalid adapter sequence");
    }
    const [code] = await closed;
    assert.ok(code === 0 && completed && inference, "Local ACP did not complete, exit " + code);
    active();
    writeSource(inside, completed.source);
    const result = verifyWorkspace(inside);
    assert.ok(result.sha === base.sha && result.passed === 2);
    console.log({ protocol: 1, mode: "read-only", prompts: 1, modelCalls: 1, tokens: inference.tokens,
      rejectedRequests: completed.rejected, passed: result.passed, external: "verified",
      elapsedMs: Math.round(performance.now() - started) });
    return completed.source;
  } finally {
    clearTimeout(timeout);
    gitea?.signal?.removeEventListener("abort", stop);
    worker.stdin.destroy();
    if (worker.exitCode === null) worker.kill();
    await closed.catch(() => {});
  }
}
