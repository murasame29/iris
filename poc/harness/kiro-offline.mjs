// Executed inside the Pod. Never return raw CLI output or account information.
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { performance } from "node:perf_hooks";

function requireCheck(ok, check) {
  if (!ok) throw Error("Kiro offline check failed: " + check);
}

const home = "/work/home";
const env = {
  HOME: home, TMPDIR: home, XDG_RUNTIME_DIR: home, XDG_DATA_HOME: home + "/.local/share",
  PATH: "/work/bin:/usr/bin:/bin", DO_NOT_TRACK: "1", NO_COLOR: "1", NO_BROWSER: "1",
  AWS_EC2_METADATA_DISABLED: "true",
};
function cli(args, input = "") {
  const start = performance.now();
  const result = spawnSync("/work/bin/kiro-cli", args, {
    input, env, cwd: home, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 65536, encoding: "utf8",
  });
  requireCheck(!result.error && result.signal === null, "CLI execution");
  return { ...result, elapsedMs: Math.round(performance.now() - start) };
}
function success(args) {
  const result = cli(args);
  requireCheck(result.status === 0, args[0]);
  return result.stdout.trim();
}
requireCheck(process.getuid() === 10001 && readFileSync("/sys/class/net/eth0/ifalias", "utf8").trim() === "iris-kiro",
  "Pod identity");
requireCheck(readdirSync(home).length === 0, "fresh home");
const version = success(["--version"]);
requireCheck(version === "kiro-cli 2.37.0", "version");
for (const [key, value] of [["telemetry.enabled", "false"], ["app.disableAutoupdates", "true"], ["acp.agentEngine", "v2"]]) {
  success(["settings", key, value]);
  const read = success(["settings", key]);
  requireCheck(read === value || read === value + " (global)", key);
}
const initialize = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: 1, clientCapabilities: {} } }) + "\n";
const acp = [];
for (const engine of ["v2", "v3"]) {
  const args = ["acp", "--agent-engine", engine, "--trust-tools="];
  if (engine === "v3") args.push("--auth-method", "client");
  const result = cli(args, initialize);
  requireCheck(result.status === 1 && result.stdout.trim() === ""
    && result.stderr.trim() === "error: You are not logged in, please log in with kiro-cli login", "ACP " + engine);
  acp.push({ engine, status: "auth-required", elapsedMs: result.elapsedMs });
}
console.log(JSON.stringify({ version, settings: 3, prompts: 0, acp }));
