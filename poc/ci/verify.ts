import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Attempt = { sha: string; runId: string };
export type Report = Attempt & {
  status: "passed" | "failed" | "skipped" | "empty" | "invalid";
  tests: number;
  passed: number;
  exit: number | null;
  log: string[];
};

// The two tests and this verifier are part of the trusted fixture.
const required = 2;

export function accepted(expected: Attempt, actual: Report | undefined): boolean {
  return !!actual && /^[a-f0-9]{40}$/.test(expected.sha) && !!expected.runId
    && actual.sha === expected.sha && actual.runId === expected.runId
    && actual.status === "passed" && actual.exit === 0
    && actual.tests === required && actual.passed === required;
}

export function verify(cwd: string, runId: string, negativeControl = false): Report {
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
  const args = ["--test", "--test-isolation=none", "--test-reporter=tap"];
  if (negativeControl) args.push("--test-name-pattern=^iris-no-match$");
  const dir = mkdtempSync(join(tmpdir(), "iris-tap-"));
  let exit: number | null;
  let tap: string;
  try {
    const report = join(dir, "result.tap");
    const result = spawnSync(process.execPath, [
      ...args, `--test-reporter-destination=${report}`, "add.test.js",
    ], { cwd, stdio: "ignore", env: { PATH: "/usr/bin:/bin" }, timeout: 10_000 });
    if (result.error) throw result.error;
    exit = result.status;
    tap = readFileSync(report, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // Keep only the TAP counters. Arbitrary test output must not enter the audit report.
  const log = tap.split("\n").filter(line =>
    /^# (tests|pass|fail|cancelled|skipped|todo) \d+$/.test(line));
  const count = (name: string) => {
    const matches = log.filter(line => line.startsWith(`# ${name} `));
    return matches.length === 1 ? Number(matches[0]!.split(" ")[2]) : -1;
  };
  const tests = count("tests");
  const passed = count("pass");
  let status: Report["status"] = "invalid";
  if (exit !== null && exit !== 0) status = "failed";
  if (exit === 0 && tests === 0) status = "empty";
  if (exit === 0 && tests === required && passed === required
      && ["fail", "cancelled", "skipped", "todo"].every(key => count(key) === 0)) {
    status = "passed";
  }
  return { sha, runId, status, tests, passed, exit, log };
}
