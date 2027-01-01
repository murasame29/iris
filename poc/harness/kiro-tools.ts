// Stdio for the CLI, a fresh private Unix connection for each fixed fixture operation.
import { once } from "node:events";
import { createConnection } from "node:net";
import type { Duplex, Writable } from "node:stream";

const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const empty = { type: "object", properties: {}, additionalProperties: false };
const tools = [
  { name: "read_add", description: "Read the complete add.js fixture.", inputSchema: empty },
  { name: "write_add", description: "Replace add.js with the complete corrected source, preserving formatting.",
    inputSchema: { ...empty, properties: { source: { type: "string", maxLength: 2048 } }, required: ["source"] } },
  { name: "test_add", description: "Run the fixed addition tests on the current add.js.", inputSchema: empty },
];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function* lines(input: AsyncIterable<Buffer>) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = Buffer.alloc(0);
  for await (const chunk of input) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      if (pending.length + part.length > 8192) throw Error();
      pending = Buffer.concat([pending, part]);
      if (end < 0) break;
      yield decoder.decode(pending);
      pending = Buffer.alloc(0);
      start = end + 1;
    }
  }
  if (pending.length) throw Error(); // Never execute an unterminated request.
}

async function call(socket: Duplex, name: string, args: object) {
  const timeout = setTimeout(() => socket.destroy(new Error()), 25_000);
  try {
    socket.write(JSON.stringify({ name, arguments: args }) + "\n");
    let text: string | undefined;
    for await (const line of lines(socket)) {
      const reply: unknown = JSON.parse(line);
      if (text !== undefined || !record(reply) || Object.keys(reply).length !== 1 || typeof reply.text !== "string") throw Error();
      text = reply.text;
    }
    if (text === undefined) throw Error();
    return { content: [{ type: "text", text }] };
  } finally {
    clearTimeout(timeout);
    socket.destroy();
  }
}

export async function serve(path: string, input: AsyncIterable<Buffer>, output: Writable,
  connect: (path: string) => Duplex = createConnection) {
  if (!/^\/tmp\/iris-kiro-tools-[a-zA-Z0-9]{6}\/pod\.sock$/.test(path)) throw Error();
  let state: "new" | "initialized" | "ready" = "new";
  async function reply(id: unknown, body: object) {
    if (!output.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n")) await once(output, "drain");
  }
  const error = (id: unknown, code: number, message: string) => reply(id, { error: { code, message } });
  try {
    for await (const line of lines(input)) {
      let rpc: unknown;
      try { rpc = JSON.parse(line); }
      catch { await error(null, -32700, "Parse error"); continue; }
      if (!record(rpc) || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
        await error(null, -32600, "Invalid request");
        continue;
      }
      const { id, method, params } = rpc;
      if (id === undefined) {
        if (method === "notifications/initialized" && state === "initialized") state = "ready";
        continue;
      }
      if (!Number.isSafeInteger(id) && !(typeof id === "string" && /^[\w.:-]{1,128}$/.test(id))) {
        await error(null, -32600, "Invalid request");
      } else if (method === "ping") {
        await reply(id, { result: {} });
      } else if (method === "initialize" && state === "new" && record(params) && typeof params.protocolVersion === "string") {
        state = "initialized";
        await reply(id, { result: {
          protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
          capabilities: { tools: {} }, serverInfo: { name: "iris-add", version: "1.0.0" },
        } });
      } else if (state !== "ready") {
        await error(id, -32600, "Not initialized");
      } else if (method === "tools/list") {
        await reply(id, { result: { tools } });
      } else if (method === "tools/call") {
        const name = record(params) ? params.name : undefined;
        const args = record(params) && "arguments" in params ? params.arguments : {};
        if (!record(params) || Object.keys(params).some(k => !["name", "arguments", "_meta"].includes(k))
            || typeof name !== "string" || !tools.some(tool => tool.name === name) || !record(args)
            || (name === "write_add"
              ? Object.keys(args).length !== 1 || typeof args.source !== "string" || args.source.length > 2048
              : Object.keys(args).length !== 0)) {
          await error(id, -32602, "Invalid tool arguments");
          continue;
        }
        try { await reply(id, { result: await call(connect(path), name, args) }); }
        catch { await error(id, -32603, "Fixture operation failed"); }
      } else {
        await error(id, -32601, "Method not found");
      }
    }
  } catch {
    await error(null, -32700, "Invalid frame");
  }
}

if (import.meta.main) {
  process.stdout.on("error", () => process.exit(1));
  try {
    if (process.argv.length !== 3) throw Error();
    await serve(process.argv[2], process.stdin, process.stdout);
  } catch { process.exitCode = 1; }
}
