import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Attempt = { sha: string; runId: string };
export type Report = Attempt & {
  status: "passed" | "failed" | "skipped" | "empty" | "invalid";
  tests: number;
  passed: number;
  exit: number | null;
  log: string[];
};

const required = 2;
const pins = {
  "add.js": "75cfacb7faac086c50b23ac4b29a709eb8680999e6756f620ca76d42aba07cab",
  "add.test.js": "0e0ad34231bda9587d2308d0bc9038e610da6010791a0c3dc3db6387c2be0b1a",
  "package.json": "5d30fca65946c4cee4120bf13d89aeddd743d0163282c16ab2435fb7ad7697fd",
};

function sample(path: string) {
  // Inspect the opened file itself. A symlink or FIFO must not redirect or stall the check.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    const bytes = Buffer.alloc(4096);
    if (!stat.isFile() || stat.size >= bytes.length || readSync(fd, bytes) !== stat.size) {
      throw Error("Invalid fixture file");
    }
    return bytes.subarray(0, stat.size);
  } finally {
    closeSync(fd);
  }
}

function materialize(cwd: string, dir: string) {
  for (const [name, hash] of Object.entries(pins)) {
    const original = sample(join(import.meta.dirname, "../../fixtures/add", name));
    if (createHash("sha256").update(original).digest("hex") !== hash) throw Error("Invalid fixture template");
    const actual = sample(join(cwd, name));
    // Checkout bytes only select between known samples. Never execute or copy them.
    const approved = name === "add.js" && !actual.equals(original)
      ? Buffer.from(original.toString().replace("a - b", "a + b")) : original;
    if (!actual.equals(approved)) throw Error("Unexpected fixture content");
    writeFileSync(join(dir, name), approved, { flag: "wx", mode: 0o600 });
  }
}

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
  const dir = mkdtempSync("/tmp/iris-tap-");
  let exit: number | null;
  let tap: string;
  try {
    materialize(cwd, dir);
    const report = join(dir, "result.tap");
    const result = spawnSync(process.execPath, [
      "--permission", `--allow-fs-read=${dir}`, `--allow-fs-write=${report}`,
      ...args, `--test-reporter-destination=${report}`, "add.test.js",
    ], { cwd: dir, stdio: "ignore", env: {}, timeout: 10_000 });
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
