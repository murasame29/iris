import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// Only the installed Crew interpreter and these two fixed workers are eligible.
export async function crewProcess(input: "included" | { source: string }, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const bin = dirname(realpathSync(join(homedir(), ".local/bin/kirocrew")));
  const live = input === "included";
  const args = live ? ["-IB", join(import.meta.dirname, "crew-live.py"), "--included-credits", process.execPath]
    : ["-I", "-B", join(import.meta.dirname, "crew-exec.py"), process.execPath, "--source-stdin"];
  const child = spawn(join(bin, "python"), args, { cwd: "/tmp", env: {}, detached: true,
    stdio: ["pipe", "pipe", "ignore"] });
  let stopped = false, output = "";
  let force: NodeJS.Timeout | undefined;
  function killGroup() {
    if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    child.kill("SIGTERM"); // Allow Python to close its sessions before forced termination.
    force = setTimeout(killGroup, 3000);
  }
  const timeout = setTimeout(stop, live ? 165_000 : 50_000);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const closed = new Promise<number | null>(resolve => {
      child.once("error", stop);
      child.once("close", resolve);
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (stopped) return;
      if (Buffer.byteLength(output + chunk) > 16_384) stop();
      else output += chunk;
    });
    child.stdin.on("error", stop);
    child.stdin.end(live ? undefined : input.source);
    if (await closed !== 0 || stopped) {
      killGroup();
      throw Error("Crew fixture check failed");
    }
    return output;
  } finally {
    clearTimeout(timeout);
    clearTimeout(force);
    signal?.removeEventListener("abort", stop);
  }
}
