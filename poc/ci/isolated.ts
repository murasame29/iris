import childProcess from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { accepted, type Report } from "./verify.ts";

const image = "docker.io/library/node:24.11.1-alpine@sha256:682368d8253e0c3364b803956085c456a612d738bd635926d73fa24db3ce53d7";
const original = "export function add(a, b) {\n  return a - b;\n}\n";
const fix = original.replace("a - b", "a + b");
const wrong = original.replace("a - b", "a * b");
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

// The separate source checker receives text only. Never link or evaluate the parsed module.
export const staticChecks = String.raw`const content = source.replace(/\r\n/g, "\n");
const clean = source.trim().length > 0 && source.endsWith("\n") && !/[\x00\r]/.test(content)
  && !(source.includes("\r\n") && /(?<!\r)\n/.test(source))
  && !/^[ \t]*(?:<{7,}|>{7,}|={7,}|\|{7,})(?:[ \t]|$)/m.test(content);

function closedFences() {
  let open;
  for (const line of content.split("\n")) {
    const match = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    const [, fence, rest] = match;
    if (!open) {
      if (fence[0] === "\x60" && rest.includes("\x60")) return false;
      open = fence;
    } else if (fence.startsWith(open) && !rest.trim()) {
      open = undefined;
    }
  }
  return !open;
}

const code = kind === "js" || kind === "ts";
let valid = false;
if (code) {
  try {
    const js = kind === "ts" ? stripTypeScriptTypes(source, { mode: "transform" }) : source;
    new SourceTextModule(js);
    valid = true;
  } catch { /* Do not return compiler diagnostics or source text. */ }
} else if (kind === "md" || kind === "txt") {
  valid = !/[\x00-\x08\x0b-\x1f\x7f]/.test(content) && (kind !== "md" || closedFences());
}
`;

const staticWorker = String.raw`
import { text } from "node:stream/consumers";
import { stripTypeScriptTypes } from "node:module";
import { SourceTextModule } from "node:vm";
const { source, kind, runId } = JSON.parse(await text(process.stdin));
${staticChecks}console.log(JSON.stringify([runId, ["text", clean], [code ? "syntax" : "document", valid]]));
`;

const baseArgs = [
  "create", "-i", "--pull=never", "--network=none", "--read-only", "--ipc=none",
  "--user=10001:10001", "--cap-drop=ALL", "--security-opt=no-new-privileges",
  "--cpus=0.25", "--memory=96m", "--memory-swap=96m", "--pids-limit=32", "--log-driver=none",
  "--entrypoint=/usr/local/bin/node", image, "--permission",
];
export const createArgs = Object.freeze([...baseArgs, "--input-type=module", "-e", worker]);
const staticArgs = Object.freeze([
  ...baseArgs, "--experimental-vm-modules", "--no-warnings", "--input-type=module", "-e", staticWorker,
]);

type Result = { exit: number | null; stdout: string; stderr: string };
const containerId = /^[a-f0-9]{64}$/;
export class CleanupError extends Error {}

async function container(input: string, signal: AbortSignal, mode: "fixture" | "static" = "fixture"): Promise<Result> {
  const args = mode === "static" ? staticArgs : createArgs;
  const home = await mkdtemp("/tmp/iris-docker-");
  const label = "iris." + mode + "=" + randomUUID();
  function docker(args: string[], stdin?: string, abort?: AbortSignal): Promise<Result> {
    return new Promise(resolve => {
      const child = childProcess.execFile("/usr/bin/docker", args, {
        cwd: home, env: { HOME: home, PATH: "/usr/bin:/bin", DOCKER_HOST: "unix:///var/run/docker.sock" },
        encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 4096, signal: abort,
      }, (error, stdout, stderr) => {
        resolve({ exit: error ? null : 0, stdout, stderr });
      });
      child.stdin?.on("error", () => {}).end(stdin);
    });
  }

  // A lost create response can leave a container without a known ID. Only adopt the
  // unique full ID matching this invocation's private label. Never delete by name.
  async function cleanup(id?: string) {
    for (let pass = 0; pass < 3; pass++) {
      if (id) await docker(["rm", "-f", id]);
      const list = await docker(["ps", "-aq", "--no-trunc", "--filter", "label=" + label]);
      if (list.exit !== 0 || list.stderr) continue;
      const found = list.stdout.trim();
      if (!found) return;
      if (!containerId.test(found) || (id && found !== id)) break;
      id = found;
    }
    throw new CleanupError("CI container cleanup could not be confirmed");
  }

  try {
    if (signal.aborted) throw Error("CI interrupted");
    let id: string | undefined;
    try {
      // Wait for create even after cancellation so its ID can be reclaimed.
      const created = await docker(["create", "--label", label, ...args.slice(1)]);
      const candidate = created.stdout.trim();
      if (created.exit !== 0 || !containerId.test(candidate)) throw Error("Cannot create local CI container");
      id = candidate;
      if (signal.aborted || created.stderr) throw Error("CI interrupted");
      const run = await docker(["start", "-ai", id], input, signal);
      if (signal.aborted || run.exit !== 0) throw Error("CI container did not complete");
      const state = await docker(["inspect", "--format", "{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}", id],
        undefined, signal);
      if (signal.aborted || state.exit !== 0 || state.stderr || state.stdout.trim() !== "exited 0 false") {
        throw Error("CI container did not exit cleanly");
      }
      return run;
    } finally {
      await cleanup(id);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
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

// The manager must establish the commit-to-source association before calling this function.
export async function checkFixture(sha: string, source: string, signal: AbortSignal): Promise<Report> {
  if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha) || /^0+$/.test(sha)
      || (source !== original && source !== wrong && source !== fix)) throw Error("Invalid fixture input");
  if (signal.aborted) throw Error("CI interrupted");
  const attempt = { sha, runId: randomUUID() };
  const result = await container(JSON.stringify({ source, runId: attempt.runId, inputs }), signal);
  if (signal.aborted) throw Error("CI interrupted");
  return grade(attempt, result);
}

// The manager reads the exact blob for this commit. Only the file kind enters the container.
export async function checkSource(sha: string, path: string, source: string, signal: AbortSignal): Promise<Report> {
  if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha) || /^0+$/.test(sha)
      || typeof path !== "string" || path.length > 240
      || !/^(?:[a-z0-9_-][a-z0-9._-]*\/)*[a-z0-9_-][a-z0-9._-]*\.(?:md|txt|ts|js)$/i.test(path)
      || typeof source !== "string" || source.length > 32768 || Buffer.byteLength(source) > 32768
      || !source.isWellFormed()) throw Error("Invalid static check input");
  if (signal.aborted) throw Error("CI interrupted");
  const kind = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const runId = randomUUID();
  const result = await container(JSON.stringify({ source, kind, runId }), signal, "static");
  if (signal.aborted) throw Error("CI interrupted");
  const second = kind === "js" || kind === "ts" ? "syntax" : "document";
  // Accept only one of four exact frames from this invocation, with no extra output.
  if (result.exit === 0 && !result.stderr) {
    for (const clean of [true, false]) for (const valid of [true, false]) {
      if (result.stdout !== JSON.stringify([runId, ["text", clean], [second, valid]]) + "\n") continue;
      const passed = Number(clean) + Number(valid);
      return { sha, runId, tests: 2, passed, exit: 0, status: passed === 2 ? "passed" : "failed", log: [] };
    }
  }
  throw Error("Invalid static check result");
}

export async function isolated(execute: (input: string) => Result | Promise<Result>) {
  async function run(source: string, forged = false) {
    // Git blob ID of the exact bytes sent, not a commit or an ID supplied by the candidate.
    const sha = createHash("sha1").update(`blob ${Buffer.byteLength(source)}\0`).update(source).digest("hex");
    const attempt = { sha, runId: randomUUID() };
    const result = await execute(JSON.stringify({ source, runId: attempt.runId, inputs }));
    const report = grade(attempt, result);
    if (forged && (!result.stdout.startsWith(fake) ||
        !accepted(attempt, grade(attempt, { ...result, stdout: result.stdout.slice(fake.length) })))) {
      throw Error("Missing forged log control");
    }
    return report;
  }
  const broken = await run(original);
  const fixed = await run(fix);
  const restored = await run(fix);
  const spoof = await run(`console.log(${JSON.stringify(fake.trimEnd())});\n` + fix, true);
  if (broken.status !== "failed" || broken.passed !== 0 || !accepted(fixed, fixed) ||
      !accepted(restored, restored) || restored.sha !== fixed.sha || restored.runId === fixed.runId ||
      spoof.status !== "invalid") throw Error("Unexpected isolated CI result");
  return { broken, fixed, restored, spoof };
}

if (import.meta.main) {
  if (process.argv.length !== 3 || process.argv[2] !== "--docker") throw Error("usage: node poc/ci/isolated.ts --docker");
  const stop = new AbortController();
  for (const event of ["SIGINT", "SIGTERM"] as const) process.on(event, () => stop.abort());
  console.log(JSON.stringify(await isolated(input => container(input, stop.signal)), null, 2));
}
