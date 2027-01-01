import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { fixture } from "../identity/github.ts";

const execute = promisify(execFile);
const failed = "Kiro Crew did not return one verified, reviewed edit. No fallback.";

export function crewResult(stdout: string) {
  try {
    const r = JSON.parse(stdout);
    if (r.stage === "matched" && r.turns === 2 && r.passed === 2 && r.reviewed === true && r.completed === true
        && [r.startupMs, r.runMs].every(n => Number.isSafeInteger(n) && n >= 0) && r.startupMs <= r.runMs
        && Array.isArray(r.credits) && r.credits.length === 2
        && r.credits.every((v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0)
        && r.candidate === fixture.replace("a - b", "a + b")) {
      return { candidate: r.candidate as string, startupMs: r.startupMs as number, runMs: r.runMs as number,
        credits: r.credits as number[] };
    }
  } catch { /* Protocol errors must not include raw output. */ }
  throw Error(failed);
}

export async function crewLive() {
  try {
    const bin = dirname(realpathSync(join(homedir(), ".local/bin/kirocrew")));
    const { stdout } = await execute(join(bin, "python"), ["-IB", join(import.meta.dirname, "crew-live.py"),
      "--included-credits", process.execPath], {
      env: {}, cwd: "/tmp", encoding: "utf8", timeout: 165_000, killSignal: "SIGKILL", maxBuffer: 16_384,
    });
    return crewResult(stdout);
  } catch { throw Error(failed); }
}
