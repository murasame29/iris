import childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

const limit = 128 * 1024;
const unavailable = "Could not confirm remaining Kiro Free plan credits.";

export function parseFreeUsage(text: string): { used: number; total: number } {
  if (Buffer.byteLength(text) > limit) throw new Error(unavailable);
  const lines = stripVTControlCharacters(text).split(/\r?\n/).map(line => line.trim().replace(/\s+/g, " "));
  const headers = lines.filter(line => /Estimated Usage|\bKIRO (FREE|PRO|POWER|ENTERPRISE|TEAM)\b/i.test(line));
  const credits = lines.filter(line => /^Credits *\(|covered in plan/i.test(line));
  if (headers.length !== 1 || !/^Estimated Usage \| resets on \d{4}-\d{2}-\d{2} \| KIRO FREE$/.test(headers[0])
      || credits.length !== 1 || lines.indexOf(credits[0]) < lines.indexOf(headers[0])) {
    throw new Error(unavailable);
  }
  // Bonus and additional credit lines do not count toward the included balance.
  const match = /^Credits \((\d{1,9}(?:\.\d{1,2})?) of (\d{1,9}(?:\.\d{1,2})?) covered in plan\), \d{1,3}(?:\.\d+)?%$/.exec(credits[0]);
  if (!match || Number(match[1]) >= Number(match[2])) throw new Error(unavailable);
  return { used: Number(match[1]), total: Number(match[2]) };
}

// A snapshot of the CLI estimate. It cannot reserve credits or limit the cost of a later turn.
export function freeUsage(until = Infinity): { used: number; total: number } {
  let root: string | undefined;
  try {
    root = mkdtempSync("/tmp/iris-kiro-usage-");
    const cwd = join(root, "work");
    const agents = join(cwd, ".kiro/agents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, "iris-check.json"), JSON.stringify({
      name: "iris-check", description: "Check plan usage only", prompt: "Never use tools.",
      tools: [], allowedTools: [], resources: [], hooks: {}, mcpServers: {}, includeMcpJson: false,
    }), { mode: 0o600 });
    const local = join(homedir(), ".local/bin");
    const env = {
      HOME: root, TMPDIR: root, XDG_RUNTIME_DIR: root, PATH: local + ":/usr/bin:/bin",
      XDG_DATA_HOME: process.env.XDG_DATA_HOME || join(homedir(), ".local/share"),
      AWS_EC2_METADATA_DISABLED: "true", NO_COLOR: "1", NO_BROWSER: "1", DO_NOT_TRACK: "1",
    };
    const deadline = performance.now() + Math.min(45_000, until - Date.now());
    let budget = limit;
    function run(args: string[]) {
      const timeout = Math.floor(deadline - performance.now());
      if (timeout <= 0 || budget <= 0) throw new Error(unavailable);
      const result = childProcess.spawnSync(join(local, "kiro-cli"), args, {
        cwd, env, timeout, killSignal: "SIGKILL", maxBuffer: budget, stdio: ["ignore", "pipe", "pipe"],
      });
      if (result.error || result.signal || result.status !== 0) throw new Error(unavailable);
      budget -= result.stdout.length + result.stderr.length;
      if (budget < 0) throw new Error(unavailable);
      return result.stdout.toString("utf8") + "\n" + result.stderr.toString("utf8");
    }
    if (run(["--version"]).trim() !== "kiro-cli 2.37.0") throw new Error(unavailable);
    return parseFreeUsage(run(["chat", "--agent-engine", "v2", "--agent", "iris-check", "--trust-tools=",
      "--no-interactive", "/usage"]));
  } catch {
    throw new Error(unavailable);
  } finally {
    if (root) {
      try { rmSync(root, { recursive: true, force: true }); }
      catch { throw new Error("Kiro usage scratch cleanup failed."); }
    }
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3 || process.argv[2] !== "--check-free") {
    console.error("Usage: node poc/harness/kiro-usage.ts --check-free");
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(freeUsage())); }
    catch { console.error(unavailable); process.exitCode = 1; }
  }
}
