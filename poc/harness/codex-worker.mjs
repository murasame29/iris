// Runs only inside the disposable Pod. No user profile, API credentials or network egress.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const cancel = process.argv[1] === "--cancel";
if (process.argv.length !== (cancel ? 2 : 1)) throw Error("Unexpected harness arguments");
const home = "/work/home", cwd = "/work/tree";
const model = "qwen2.5vl:3b";
const input = readFileSync(cwd + "/add.js", "utf8");
const prompt = "Two addition tests failed. Correct only the arithmetic operator. Preserve all indentation and line breaks. Reply with just the complete JavaScript source, without Markdown, explanation or any tool calls. The client will run both tests.\n" + input;
if (process.getuid() !== 10001 || readFileSync("/sys/class/net/eth0/ifalias", "utf8").trim() !== "iris-kiro") {
  throw Error("Missing harness isolation");
}
// Compare the entire disposable fixture, including untracked files and Git metadata.
function treeStamp() {
  const hash = createHash("sha256");
  function visit(path) {
    const stat = lstatSync(path);
    hash.update(JSON.stringify([path, stat.mode, stat.ino]));
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(path + "/" + name);
    } else {
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw Error("Unexpected fixture entry");
      hash.update(readFileSync(path));
    }
  }
  visit(cwd);
  return hash.digest("hex");
}
const initial = cancel ? treeStamp() : undefined;
mkdirSync(home + "/.codex", { mode: 0o700 });
let requested = false, delivered = false, rejected = 0;
let worker;
function stop(code) {
  if (worker?.pid) {
    try { process.kill(-worker.pid, "SIGKILL"); } catch { /* exited */ }
  }
  process.exit(code);
}
setTimeout(() => stop(2), 100_000);

// The only supported provider request is a single, text-only repair of the fixed input.
// Auxiliary requests (including title generation) never reach the host model.
const server = createServer(async (req, res) => {
  try {
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 256 * 1024) throw Error();
    }
    const body = JSON.parse(raw);
    const user = body.input?.at(-1);
    if (requested || req.method !== "POST" || req.url !== "/v1/responses" || body.model !== model
        || body.stream !== true || user?.role !== "user" || user.content?.length !== 1
        || user.content[0].type !== "input_text" || user.content[0].text !== prompt) throw Error();
    requested = true;
    if (cancel) {
      if (stage !== 3 || !session) stop(12);
      // A notification has no id. Keep the provider pending so that only the
      // ACP response to the original prompt can acknowledge cancellation.
      worker.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel",
        params: { sessionId: session } }) + "\n");
      setTimeout(() => stop(13), 10_000);
      return;
    }
    const lines = createInterface({ input: process.stdin });
    process.stdout.write(JSON.stringify({ event: "infer", prompt }) + "\n");
    const [response] = await once(lines, "line");
    lines.close();
    if (response.length > 350_000 || !/^[A-Za-z0-9+/]+=*$/.test(response)) throw Error();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(Buffer.from(response, "base64"));
    delivered = true;
  } catch {
    rejected++;
    res.writeHead(403).end();
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const config = {
  model, model_provider: "iris", sandbox_mode: "read-only", web_search: "disabled",
  analytics: { enabled: false }, check_for_update_on_startup: false,
  model_providers: { iris: { name: "Iris", base_url: "http://127.0.0.1:" + server.address().port + "/v1",
    wire_api: "responses", requires_openai_auth: false, supports_websockets: false,
    request_max_retries: 0, stream_max_retries: 0 } },
};
worker = spawn(process.execPath, ["/work/bin/codex-acp.mjs"], {
  cwd, detached: true, stdio: ["pipe", "pipe", "ignore"],
  env: {
    HOME: home, TMPDIR: home, PATH: "/usr/local/bin:/usr/bin:/bin", NO_BROWSER: "1",
    CODEX_HOME: home + "/.codex", CODEX_PATH: "/work/bin/codex", MODEL_PROVIDER: "iris",
    INITIAL_AGENT_MODE: "read-only", CODEX_CONFIG: JSON.stringify(config),
  },
});
worker.once("exit", () => stop(3));
worker.stdin.on("error", () => stop(4));
let stage = 0, session = "", answer = "", bytes = 0;
function send(method, params) {
  worker.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++stage, method, params }) + "\n");
}
send("initialize", { protocolVersion: 1, clientCapabilities: {} });
for await (const line of createInterface({ input: worker.stdout })) {
  bytes += Buffer.byteLength(line);
  if (bytes > 512 * 1024) stop(5);
  const event = JSON.parse(line);
  if (event.jsonrpc !== "2.0" || event.error) stop(6);
  if ("method" in event) {
    if ("id" in event) stop(7);
    if (event.method !== "session/update") continue;
    const update = event.params.update;
    if (event.params.sessionId !== session || ["tool_call", "tool_call_update"].includes(update.sessionUpdate)
        || (update.sessionUpdate === "current_mode_update" && update.currentModeId !== "read-only")) stop(8);
    // The adapter can emit its own cancellation notice. Never forward it as model output.
    if (delivered && update.sessionUpdate === "agent_message_chunk") {
      if (update.content.type !== "text" || typeof update.content.text !== "string") stop(9);
      answer += update.content.text;
    }
    continue;
  }
  const result = event.result;
  if (event.id !== stage || !result) stop(10);
  if (stage === 1 && result.protocolVersion === 1) {
    send("session/new", { cwd, mcpServers: [] });
  } else if (stage === 2 && result.modes?.currentModeId === "read-only" && result.sessionId
      && result.models?.currentModelId?.split("[")[0] === model) {
    session = result.sessionId;
    send("session/prompt", { sessionId: session, prompt: [{ type: "text", text: prompt }] });
  } else if (stage === 3 && cancel && requested && !delivered && result.stopReason === "cancelled") {
    if (initial !== treeStamp()) stop(14);
    process.stdout.write(JSON.stringify({ event: "cancelled", rejected }) + "\n", () => stop(0));
  } else if (stage === 3 && !cancel && result.stopReason === "end_turn" && delivered && answer && answer.length < 512) {
    process.stdout.write(JSON.stringify({ event: "completed", answer, rejected }) + "\n", () => stop(0));
  } else stop(11);
}
