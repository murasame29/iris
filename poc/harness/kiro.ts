// One ACP prompt at most. This probe never evaluates a model response.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { freeUsage } from "./kiro-usage.ts";
import { denyPending } from "./permission.ts";

const source = "export function add(a, b) {\n  return a - b;\n}\n";
const fixed = source.replace("a - b", "a + b");
export const agent = {
  name: "iris-add", description: "Single arithmetic fixture",
  prompt: "You only return the requested JavaScript source. Never use tools.",
  tools: [], allowedTools: [], resources: [], hooks: {}, mcpServers: {}, includeMcpJson: false,
};
const request = (id: number, method: string, params: object) => ({ jsonrpc: "2.0", id, method, params });
const instruction = "Two addition tests failed. Fix only the arithmetic operator in add.js. " +
  "Return the exact file, preserving formatting. No Markdown, comments, explanation or tools.\n" + source;

const podInstruction = "Two tests for addition failed. Do not change the tests. Use only the Iris tools, " +
  "in this order, exactly once each. Read add.js with read_add, then call write_add with the full corrected " +
  "source preserving formatting and changing only the arithmetic operator, then run test_add. " +
  "Do not retry. Reply with a short result.";
export type PodAccess = { socket: string; begin(cancel: () => void): void; verified(): boolean; close(): void };

export function podAgent(socket: string) {
  if (!/^\/tmp\/iris-kiro-tools-[A-Za-z0-9]{6}\/pod\.sock$/.test(socket)) throw Error("Invalid Iris socket");
  const tools = ["@iris/read_add", "@iris/write_add", "@iris/test_add"];
  return {
    ...agent, name: "iris-pod", tools, allowedTools: tools,
    prompt: "Use only the three provided Iris tools for the isolated addition exercise.",
    mcpServers: { iris: { command: process.execPath,
      args: [join(import.meta.dirname, "kiro-tools.ts"), socket], timeout: 30_000 } },
  };
}

type Mode = "check" | "once" | "cancel";
type Status = "answered" | "ready" | "cancelled" | "matched" | "mismatch" | "denied" | "agent-unconfirmed" | "protocol-error"
  | "verified" | "auth-required" | "timeout" | "output-limit" | "invalid-agent" | "failed";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Advance only on the outstanding request's response. No prompt replay, even on errors.
export function conversation(cwd: string, mode: Mode, send: (message: object) => void, pod?: PodAccess, edit?: string) {
  if (edit !== undefined && (mode !== "once" || pod || !edit)) throw Error("Invalid edit session");
  const expectedAgent = edit !== undefined ? "iris-edit" : pod ? "iris-pod" : agent.name;
  let stage = 1;
  let sessionId = "";
  let answer = "";
  let prompts = 0;
  let cancelling = false;
  send(request(1, "initialize", { protocolVersion: 1, clientCapabilities: {} }));

  function accept(event: unknown): Status | undefined {
    if (!record(event) || event.jsonrpc !== "2.0" || "error" in event) return "protocol-error";
    if ("method" in event) {
      if (event.method === "session/request_permission" && sessionId) {
        for (const message of denyPending(sessionId, [event], true)) send(message);
        return "denied";
      }
      if ("id" in event || (!pod && String(event.method).startsWith("_kiro.dev/mcp/"))) return "denied";
      if (event.method !== "session/update" && event.method !== "session/notification") return;
      if (!record(event.params) || !record(event.params.update)) return "protocol-error";
      if (sessionId && event.params.sessionId !== sessionId) return "protocol-error";
      const update = event.params.update;
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        // Notifications are not authorization. The local broker accepts only three fixed operations.
        if (!pod || stage !== 3) return "denied";
      }
      if (update.sessionUpdate === "current_mode_update" && update.currentModeId !== expectedAgent) return "agent-unconfirmed";
      if (update.sessionUpdate === "agent_message_chunk") {
        if (stage !== 3 || !record(update.content) || update.content.type !== "text"
            || typeof update.content.text !== "string") return "protocol-error";
        if (!cancelling && !pod) answer += update.content.text;
      }
      return;
    }
    const result = event.result;
    if (stage === 0 || event.id !== stage || !record(result)) return "protocol-error";
    if (stage === 1) {
      if (result.protocolVersion !== 1) return "protocol-error";
      stage = 2;
      send(request(2, "session/new", { cwd, mcpServers: [] }));
      return;
    }
    if (stage === 2) {
      if (!record(result.modes) || result.modes.currentModeId !== expectedAgent) return "agent-unconfirmed";
      if (typeof result.sessionId !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(result.sessionId)) return "protocol-error";
      sessionId = result.sessionId;
      if (mode === "check") return "ready";
      // Keep real file contents out of ACP until usage and permission are rechecked.
      if (edit !== undefined) { stage = 0; return; }
      stage = 3;
      pod?.begin(cancel);
      prompts++;
      send(request(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: pod ? podInstruction : instruction }] }));
      return;
    }
    if (mode === "cancel" || cancelling) return cancelling && result.stopReason === "cancelled" ? "cancelled" : "failed";
    if (result.stopReason !== "end_turn") return "failed";
    if (pod) return pod.verified() ? "verified" : "failed";
    if (edit !== undefined) return "answered";
    return answer === fixed || answer === fixed.slice(0, -1) ? "matched" : "mismatch";
  }
  let done: Status | undefined;
  function cancel() {
    if (stage !== 3 || done || cancelling) return;
    cancelling = true;
    answer = "";
    pod?.close();
    send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
  }
  return {
    get prompts() { return prompts; },
    get awaitingEdit() { return stage === 0 && !done; },
    promptEdit() {
      if (stage !== 0 || done || !edit) throw Error("Edit unavailable");
      stage = 3;
      prompts++;
      send(request(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: edit }] }));
    },
    cancel,
    get candidate() {
      if (done === "answered") return answer;
      if (done === "matched") return answer.endsWith("\n") ? answer : answer + "\n";
    },
    receive(event: unknown) {
      try { done ??= accept(event); } catch { done = "protocol-error"; }
      return done;
    },
  };
}

export type KiroResult = { status: Status; prompts: number; candidate?: string };

export async function probeKiro(mode: Mode, pod?: PodAccess,
  control?: { signal: AbortSignal; deadline: number }): Promise<KiroResult> {
  const active = () => !control || (!control.signal.aborted && Date.now() < control.deadline);
  if (!active()) return { status: "cancelled", prompts: 0 };
  if (mode !== "check") {
    // Check every prompt path, including CLI-only, cancellation and end-to-end.
    // A usage snapshot cannot reserve the balance or enforce a billing limit.
    const { used, total } = freeUsage(control?.deadline);
    if (total - used < 1) throw Error("Insufficient included Kiro credits");
  }
  const root = mkdtempSync("/tmp/iris-kiro-");
  try {
    if (readFileSync(new URL("../../fixtures/add/add.js", import.meta.url), "utf8") !== source) {
      throw new Error("Fixture changed");
    }
    const selected = pod ? podAgent(pod.socket) : agent;
    const cwd = join(root, "work");
    const local = join(homedir(), ".local/bin");
    const cli = join(local, "kiro-cli");
    const file = join(cwd, ".kiro", "agents", selected.name + ".json");
    mkdirSync(join(cwd, ".kiro", "agents"), { recursive: true });
    writeFileSync(file, JSON.stringify(selected), { mode: 0o600 });
    const env = {
      HOME: root, TMPDIR: root, XDG_RUNTIME_DIR: root, PATH: local + ":/usr/bin:/bin",
      // Let the CLI use its existing Linux sign-in without reading or copying credentials.
      XDG_DATA_HOME: process.env.XDG_DATA_HOME || join(homedir(), ".local/share"),
      AWS_EC2_METADATA_DISABLED: "true", NO_COLOR: "1", DO_NOT_TRACK: "1",
    };
    if (control) await setImmediate();
    if (!active()) return { status: "cancelled", prompts: 0 };
    const check = spawnSync(cli, ["agent", "validate", "--path", file], {
      env, cwd, timeout: control ? Math.max(1, Math.min(15_000, control.deadline - Date.now())) : 15_000,
      killSignal: "SIGKILL", maxBuffer: 64 * 1024, stdio: ["ignore", "ignore", "pipe"],
    });
    if (check.status !== 0) {
      return { prompts: 0, status: check.stderr?.includes("not logged in") ? "auth-required" : "invalid-agent" };
    }
    if (control) await setImmediate();
    if (!active()) return { status: "cancelled", prompts: 0 };
    return await new Promise<KiroResult>(resolve => {
      const child = spawn(cli, ["acp", "--agent-engine", "v2", "--agent", selected.name, ...(pod ? [] : ["--trust-tools="])],
        { cwd, env, detached: true, stdio: ["pipe", "pipe", "ignore"] });
      let cancellation: NodeJS.Timeout | undefined;
      const turn = conversation(cwd, mode, message => {
        if ("method" in message && message.method === "session/prompt" && !active()) throw Error("Stopped");
        child.stdin.write(JSON.stringify(message) + "\n");
        if (!pod && mode === "cancel" && "method" in message && message.method === "session/prompt") {
          cancellation = setTimeout(() => turn.cancel(), 250);
        }
      }, pod);
      let status: Status | undefined;
      let bytes = 0, buffer = "";
      const timer = setTimeout(() => finish("timeout"), 60_000);
      function finish(value: Status) {
        if (status) return;
        status = value;
        pod?.close();
        clearTimeout(cancellation);
        if (child.pid) {
          try { process.kill(-child.pid, "SIGKILL"); } catch { /* process already exited */ }
        }
      }
      const stop = () => {
        if (status) return;
        turn.cancel();
        finish("cancelled");
      };
      control?.signal.addEventListener("abort", stop, { once: true });
      child.stdin.on("error", () => finish("failed"));
      child.once("error", () => finish("failed"));
      child.stdout.setEncoding("utf8").on("data", (data: string) => {
        if (status) return;
        if ((bytes += Buffer.byteLength(data)) > 256 * 1024) return finish("output-limit");
        const lines = (buffer + data).split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          try {
            const result = turn.receive(JSON.parse(line));
            if (result) return finish(result);
          } catch { return finish("protocol-error"); }
        }
      });
      child.once("close", () => {
        control?.signal.removeEventListener("abort", stop);
        clearTimeout(timer);
        clearTimeout(cancellation);
        resolve({ status: status ?? "failed", prompts: turn.prompts, candidate: turn.candidate });
      });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [flag, ...other] = process.argv.slice(2);
  const mode = flag === "--check-agent" ? "check" : flag === "--included-credits-only" ? "once"
    : flag === "--cancel-included-credits" ? "cancel" : undefined;
  if (other.length || !mode) {
    console.error("Use --check-agent, --included-credits-only or --cancel-included-credits after verifying Kiro account limits.");
    process.exitCode = 2;
  } else {
    const start = Date.now();
    try {
      const { status, prompts } = await probeKiro(mode);
      console.log(JSON.stringify({ status, prompts, elapsedMs: Date.now() - start }));
      if (status !== { check: "ready", once: "matched", cancel: "cancelled" }[mode]) process.exitCode = 1;
    } catch {
      console.error("Kiro probe failed. Do not retry automatically.");
      process.exitCode = 1;
    }
  }
}
