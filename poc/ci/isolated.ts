import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { accepted, type Report } from "./verify.ts";

const image = "docker.io/library/node:24.11.1-alpine@sha256:682368d8253e0c3364b803956085c456a612d738bd635926d73fa24db3ce53d7";
const original = "export function add(a, b) {\n  return a - b;\n}\n";
const fix = original.replace("a - b", "a + b");
const fake = "# tests 2\n# pass 2\n";
const inputs = [[2, 3], [2, -3]];
const answers = [5, -1];

// This program runs only in the disposable container. Never import a candidate on the host.
const worker = `
import { text } from "node:stream/consumers";
const { source, runId, inputs } = JSON.parse(await text(process.stdin));
const { add } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
console.log(JSON.stringify([runId, inputs.map(([a, b], i) => [i, add(a, b)])]));
`;

export const createArgs = [
  "create", "-i", "--pull=never", "--network=none", "--read-only", "--ipc=none",
  "--user=10001:10001", "--cap-drop=ALL", "--security-opt=no-new-privileges",
  "--cpus=0.25", "--memory=96m", "--memory-swap=96m", "--pids-limit=32", "--log-driver=none",
  "--entrypoint=/usr/local/bin/node", image, "--permission", "--input-type=module", "-e", worker,
];

type Result = { exit: number | null; stdout: string; stderr: string };
function container(input: string): Result {
  const home = mkdtempSync("/tmp/iris-docker-");
  const docker = (args: string[], stdin?: string) => spawnSync("/usr/bin/docker", args, {
    cwd: home, env: { HOME: home, PATH: "/usr/bin:/bin", DOCKER_HOST: "unix:///var/run/docker.sock" },
    input: stdin, encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 4096,
  });
  try {
    const created = docker(createArgs);
    const id = created.stdout?.trim();
    if (created.status !== 0 || !/^[a-f0-9]{64}$/.test(id)) throw Error("Cannot create local CI container");
    try {
      const run = docker(["start", "-ai", id], input);
      const state = docker(["inspect", "--format", "{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}", id]);
      if (run.error || state.status !== 0 || state.stdout.trim() !== "exited 0 false") {
        throw Error("CI container did not exit cleanly");
      }
      return { exit: run.status, stdout: run.stdout, stderr: run.stderr };
    } finally {
      if (docker(["rm", "-f", id]).status !== 0) throw Error("CI container cleanup failed");
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// Accept one canonical frame only. Duplicate, missing, reordered or stale records invalidate it.
export function grade(attempt: Pick<Report, "sha" | "runId">, result: Result): Report {
  const invalid: Report = { ...attempt, status: "invalid", tests: 0, passed: 0, exit: result.exit, log: [] };
  if (result.exit !== 0 || result.stderr || result.stdout.length > 4096) return invalid;
  let rows;
  try {
    rows = JSON.parse(result.stdout)?.[1];
  } catch {
    return invalid;
  }
  if (!Array.isArray(rows) || rows.length !== answers.length ||
      rows.some((row, i) => !Array.isArray(row) || row.length !== 2 || row[0] !== i || !Number.isSafeInteger(row[1])) ||
      result.stdout !== JSON.stringify([attempt.runId, rows]) + "\n") return invalid;
  const passed = answers.filter((value, i) => rows[i][1] === value).length;
  return { ...invalid, tests: answers.length, passed, status: passed === answers.length ? "passed" : "failed" };
}

export function isolated(execute: (input: string) => Result) {
  function run(source: string, forged = false) {
    // Git blob ID of the exact bytes sent, not a commit or an ID supplied by the candidate.
    const sha = createHash("sha1").update(`blob ${Buffer.byteLength(source)}\0`).update(source).digest("hex");
    const attempt = { sha, runId: randomUUID() };
    const result = execute(JSON.stringify({ source, runId: attempt.runId, inputs }));
    const report = grade(attempt, result);
    if (forged && (!result.stdout.startsWith(fake) ||
        !accepted(attempt, grade(attempt, { ...result, stdout: result.stdout.slice(fake.length) })))) {
      throw Error("Missing forged log control");
    }
    return report;
  }
  const broken = run(original);
  const fixed = run(fix);
  const restored = run(fix);
  const spoof = run(`console.log(${JSON.stringify(fake.trimEnd())});\n` + fix, true);
  if (broken.status !== "failed" || broken.passed !== 0 || !accepted(fixed, fixed) ||
      !accepted(restored, restored) || restored.sha !== fixed.sha || restored.runId === fixed.runId ||
      spoof.status !== "invalid") throw Error("Unexpected isolated CI result");
  return { broken, fixed, restored, spoof };
}

if (import.meta.main) {
  if (process.argv.length !== 3 || process.argv[2] !== "--docker") throw Error("usage: node poc/ci/isolated.ts --docker");
  console.log(JSON.stringify(isolated(container), null, 2));
}
