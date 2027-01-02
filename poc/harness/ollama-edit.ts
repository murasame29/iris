import type { Driver } from "../../packages/harness/index.ts";
import { applyEdit, editPrompt } from "./kiro-edit.ts";

// Keep the model and loopback service under manager control. No pulls or remote fallback.
const model = "qwen2.5vl:3b";
const digest = "fb90415cde1ef08aa669ae74b082d49b158729b6db1ab183c941417d507e71a1";
const origin = "http://127.0.0.1:11434";
const invalid = "Local edit unavailable";

async function response(r: Response) {
  if (r.status !== 200 || !r.body || r.redirected) throw Error(invalid);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const part of r.body) {
    if ((bytes += part.length) > 96 * 1024) throw Error(invalid);
    chunks.push(part);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

export function ollamaEditor(file: { path: string; source: string },
  authorize: (signal: AbortSignal) => Promise<boolean>, send = fetch): Driver {
  const { path, source } = file;
  return {
    billing: "offline",
    async run({ instruction, signal, deadline, harness }) {
      const active = () => !signal.aborted && Date.now() < deadline;
      try {
        if (harness !== "ollama" || !active()) throw Error();
        const prompt = editPrompt({ path, source }, instruction);
        // Bound the entire prompt, including the JSON-escaped file and instruction.
        if (Buffer.byteLength(prompt) > 14_000) throw Error();
        const options = { redirect: "error" as const, signal };
        const tags = await response(await send(origin + "/api/tags", options));
        const match = tags.models.filter((item: { name: string }) => item.name === model);
        if (match.length !== 1 || match[0].digest !== digest || !active()
            || await authorize(signal) !== true || !active()) throw Error();
        const result = await response(await send(origin + "/api/generate", {
          ...options, method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, prompt, stream: false,
            format: { type: "object", properties: { before: { type: "string" }, after: { type: "string" } },
              required: ["before", "after"], additionalProperties: false },
            options: { temperature: 0, num_ctx: 8192, num_predict: 1024 } }),
        }));
        if (!active() || result.model !== model || result.done !== true || result.done_reason !== "stop"
            || result.error || result.tool_calls || typeof result.response !== "string") throw Error();
        return { kind: "replacement", text: applyEdit(source, result.response) };
      } catch { throw Error(invalid); }
    },
  };
}
