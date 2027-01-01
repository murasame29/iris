import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

const maxBytes = 64 * 1024;
const initialize = {
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "iris-poc", version: "0.0.0" } },
};

function binary(command: string) {
  if (isAbsolute(command)) return command;
  const local = join(homedir(), ".local/bin", command);
  return existsSync(local) ? local : command;
}

async function isolated<T>(fn: (options: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<T>) {
  const root = mkdtempSync(join(tmpdir(), "iris-harness-"));
  try {
    const cwd = join(root, "workspace");
    mkdirSync(cwd);
    const env = {
      PATH: [dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
      HOME: root, TMPDIR: root, KIROCREW_HOME: join(root, "crew"),
      NO_BROWSER: "1", NO_COLOR: "1", DO_NOT_TRACK: "1", PYTHONDONTWRITEBYTECODE: "1",
      AWS_EC2_METADATA_DISABLED: "true",
    };
    return await fn({ cwd, env });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

type Result = {
  status: "initialized" | "auth-required" | "invalid" | "timeout" | "too-large" | "failed";
  protocol?: number;
  capabilities?: string[];
};

// Only return known capabilities. Never copy agentInfo, authMethods, error text or _meta.
function response(line: string): Result | undefined {
  const message = JSON.parse(line);
  if (message?.jsonrpc !== "2.0") return { status: "invalid" };
  if (message.id !== 1) return;
  const result = message.result;
  const caps = result?.agentCapabilities;
  if (message.error || result?.protocolVersion !== 1 || !caps || typeof caps !== "object" || Array.isArray(caps)) {
    return { status: "invalid" };
  }
  const capabilities = [
    "loadSession", "promptCapabilities.image", "promptCapabilities.embeddedContext",
    "sessionCapabilities.resume", "sessionCapabilities.list", "sessionCapabilities.fork",
    "mcpCapabilities.http", "mcpCapabilities.sse",
  ].filter(key => {
    const [group, field] = key.split(".");
    const value = field ? caps[group]?.[field] : caps[group];
    return group === "sessionCapabilities" ? !!value && typeof value === "object" : value === true;
  });
  return { status: "initialized", protocol: 1, capabilities };
}

export function probeAcp(command: string, args: string[], timeoutMs = 10_000) {
  return isolated(options => new Promise<Result>(resolve => {
    // Node's socket-backed stdio dropped CLI output in our WSL environment.
    // Use ordinary Unix pipes and pass every argument as a positional parameter.
    const child = spawn("/bin/bash", [
      "-c", 'exec "$@" < <(cat) > >(cat) 2> >(cat >&2)', "iris", binary(command), ...args,
    ], { ...options, detached: true });
    child.once("exit", () => child.stdin.end());
    let output = "", error = "", size = 0;
    let result: Result | undefined;
    const timer = setTimeout(() => stop({ status: "timeout" }), timeoutMs);
    function stop(value: Result) {
      if (result) return;
      result = value;
      // The adapter can spawn an app-server. Stop this private process group together.
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* already stopped */ }
      }
    }
    child.on("error", () => stop({ status: "failed" }));
    child.on("close", code => {
      clearTimeout(timer);
      const login = code === 1 && error.includes("You are not logged in");
      resolve(result ?? { status: login ? "auth-required" : "failed" });
    });
    child.stdin.on("error", () => {}); // A missing CLI or a login check can close stdin first.
    child.stderr.on("data", chunk => {
      if ((size += chunk.length) > maxBytes) stop({ status: "too-large" });
      else error += chunk.toString();
    });
    child.stdout.on("data", chunk => {
      if ((size += chunk.length) > maxBytes) return stop({ status: "too-large" });
      const lines = (output + chunk.toString()).split("\n");
      output = lines.pop()!;
      for (const line of lines) {
        try {
          const value = response(line);
          if (value) return stop(value);
        } catch { return stop({ status: "invalid" }); }
      }
    });
    child.stdin.write(JSON.stringify(initialize) + "\n");
  }));
}

export function probeCrew(command = "kirocrew") {
  return isolated(async options => {
    const config = join(options.env.HOME!, "probe.json");
    const tests = ["node", "--test", "add.test.js"];
    writeFileSync(config, JSON.stringify({
      taskrunner: { workspace_dir: options.cwd, test_command: tests, require_verification: true },
      hooks: { auto_approve_tools: [] },
    }));
    const cli = (...args: string[]) => execFileSync(binary(command), args, {
      ...options, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8",
      maxBuffer: maxBytes, timeout: 10_000, killSignal: "SIGKILL",
    }).trim();
    try {
      const help = cli("run", "--help");
      if (!help.includes("--fresh") || !help.includes("--timeout")) return { status: "invalid" };
      cli("config", "set", "--file", config);
      const get = (key: string) => cli("config", "get", key);
      const valid = get("taskrunner.workspace_dir") === options.cwd
        && JSON.stringify(JSON.parse(get("taskrunner.test_command"))) === JSON.stringify(tests)
        && get("taskrunner.require_verification").toLowerCase() === "true"
        && JSON.stringify(JSON.parse(get("hooks.auto_approve_tools"))) === "[]";
      return { status: valid ? "config-verified" : "invalid" };
    } catch { return { status: "failed" }; }
  });
}

if (import.meta.main) {
  const codex = await probeAcp("codex-acp", []);
  const kiro = await probeAcp("kiro-cli", ["acp", "--agent-engine", "v2"]);
  const crew = await probeCrew();
  console.log(JSON.stringify({ codex, kiro, crew }, null, 2));
  if (codex.status !== "initialized" || !["initialized", "auth-required"].includes(kiro.status)
      || crew.status !== "config-verified") process.exitCode = 1;
}
