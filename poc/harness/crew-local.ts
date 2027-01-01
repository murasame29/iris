import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { exactEdit, localInference, prompt } from "./codex-local.ts";

// No Crew messages or control channel cross this pipe. Only the pinned add.js
// answer enters the offline runner, which compares every byte again before use.
export async function runWithSource(input: unknown) {
  const candidate = exactEdit(input);
  const bin = dirname(realpathSync(join(homedir(), ".local/bin/kirocrew")));
  const child = spawn(join(bin, "python"),
    ["-I", "-B", join(import.meta.dirname, "crew-exec.py"), process.execPath, "--source-stdin"],
    { env: {}, stdio: ["pipe", "inherit", "inherit"], timeout: 50_000, killSignal: "SIGKILL" });
  const closed = once(child, "close");
  child.stdin.on("error", () => child.kill());
  child.stdin.end(candidate);
  const [status] = await closed;
  if (status !== 0) throw Error("Crew fixture check failed");
  return candidate;
}

if (import.meta.main) {
  if (process.argv.length !== 3 || process.argv[2] !== "--local") {
    console.error("usage: node poc/harness/crew-local.ts --local");
    process.exitCode = 2;
  } else {
    try {
      const { candidate, tokens } = await localInference(prompt);
      await runWithSource(candidate);
      console.log(JSON.stringify({ provider: "local Ollama", prompts: 1, tokens }));
    } catch {
      console.error("Local inference or Crew verification failed. No fallback.");
      process.exitCode = 1;
    }
  }
}
