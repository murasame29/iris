import assert from "node:assert/strict";
import childProcess, { execFileSync, type ExecFileOptions } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { checkSource, createArgs } from "./isolated.ts";
import { accepted } from "./verify.ts";

const sha = "f".repeat(40);
const signal = new AbortController().signal;
const id = "3".repeat(64);

type Response = { stdout: string; stderr?: string };
type Input = { source: string; kind: string; runId: string };

// Intercept every Docker invocation. Only the fixed parser runs locally on synthetic fixtures.
function mockDocker(t: TestContext, reply?: (input: Input) => Response) {
  let worker: string[] = [], label = "";
  const calls: string[] = [], homes: string[] = [];
  t.mock.method(childProcess, "execFile", (file: string, args: string[], options: ExecFileOptions,
    done: (error: Error | null, stdout: string, stderr: string) => void) => {
    assert.equal(file, "/usr/bin/docker");
    const cwd = String(options.cwd);
    calls.push(args[0]);
    const stdin = {
      on() { return stdin; },
      end(input?: string) {
        switch (args[0]) {
          case "create":
            homes.push(cwd);
            label = args[2];
            assert.match(label, /^iris\.static=[0-9a-f-]{36}$/);
            assert.deepEqual(args.slice(3, -5), createArgs.slice(1, -3));
            worker = ["--permission", ...args.slice(-5)];
            assert.deepEqual(worker.slice(1, -1), ["--experimental-vm-modules", "--no-warnings", "--input-type=module", "-e"]);
            assert.doesNotMatch(worker.at(-1)!, /\.link\(|\.evaluate\(|\bimport\s*\(|\beval\s*\(/);
            return done(null, id + "\n", "");
          case "start": {
            assert.deepEqual(args, ["start", "-ai", id]);
            const data = JSON.parse(input!);
            assert.deepEqual(Object.keys(data).sort(), ["kind", "runId", "source"]);
            assert.match(data.runId, /^[0-9a-f-]{36}$/);
            if (reply) {
              const result = reply(data);
              return done(null, result.stdout, result.stderr ?? "");
            }
            const path = join(cwd, "input");
            writeFileSync(path, input!, { mode: 0o600, flag: "wx" });
            const out = join(cwd, "stdout"), err = join(cwd, "stderr");
            const fds = [openSync(path, "r"), openSync(out, "wx", 0o600), openSync(err, "wx", 0o600)];
            try {
              execFileSync(process.execPath, worker, { cwd, env: {}, stdio: fds, timeout: 5000 });
              return done(null, readFileSync(out, "utf8"), readFileSync(err, "utf8"));
            } finally {
              fds.forEach(fd => closeSync(fd));
            }
          }
          case "inspect": return done(null, "exited 0 false\n", "");
          case "rm": assert.deepEqual(args, ["rm", "-f", id]); return done(null, "", "");
          case "ps": assert.equal(args.at(-1), "label=" + label); return done(null, "", "");
          default: throw Error("Unexpected Docker command");
        }
      },
    };
    return { stdin };
  });
  t.after(() => {
    assert.ok(homes.every(home => !existsSync(home)));
    assert.deepEqual(calls, Array(homes.length).fill(["create", "start", "inspect", "rm", "ps"]).flat());
  });
  return calls;
}

test("JS and transformed TS are parsed without resolving dependencies or evaluating user statements", async t => {
  mockDocker(t);
  const seen = new Set<string>();
  for (const [path, source] of [
    ["src/entry.js", 'import "missing-dependency";\nthrow Error("never run");\n'],
    ["src/delayed.js", 'await import("./missing.js");\nprocess.exit(9);\n'],
    ["example.ts", 'enum Color { Green }\nconst chosen: Color = Color.Green;\nthrow Error("never run");\n'],
    ["types.TS", 'import type { Shape } from "./missing.ts";\nexport const item: Shape = {};\n'],
  ]) {
    const report = await checkSource(sha, path, source, signal);
    assert.ok(accepted({ sha, runId: report.runId }, report));
    assert.deepEqual(report.log, []);
    seen.add(report.runId);
  }
  assert.equal(seen.size, 4);
  for (const [path, source] of [["x.js", "const x: number = 3;\n"], ["x.ts", "const x: = ;\n"],
    ["x.js", "export const broken = ;\n"], ["x.js", "/*\n<<<<<<< HEAD\n*/\n"]]) {
    const report = await checkSource(sha, path, source, signal);
    assert.equal(report.status, "failed");
    assert.equal(report.passed, 1);
    assert.equal(report.tests, 2);
    assert.equal(report.exit, 0);
    assert.deepEqual(report.log, []);
  }
});

test("document checks cover text integrity, conflict markers and matching Markdown fences", async t => {
  mockDocker(t);
  for (const [path, source] of [["README.md", "# 文章\n\n```ts\nconst x = ;\n````\n"],
    ["a.txt", "hello\r\n```\r\n"], ["notes.md", "  ~~~~\n~~~\n~~~~\n"]]) {
    const report = await checkSource(sha, path, source, signal);
    assert.ok(accepted({ sha, runId: report.runId }, report));
  }
  for (const source of ["", " \n", "no newline", "mix\r\nlines\n", "NUL\0\n", "abc\x1b\n",
    "<<<<<<< HEAD\n", "=======\n", "  >>>>>>> branch\n", "||||||| base\n",
    "```ts\nno closing fence\n", "~~~~\n```\n", "````\n```\n"]) {
    const report = await checkSource(sha, "README.md", source, signal);
    assert.equal(report.status, "failed");
    assert.equal(report.tests, 2);
    assert.ok(report.passed < report.tests);
    assert.equal(accepted(report, report), false);
  }
});

test("forged, partial, reordered, stale and noisy frames never count as a pass", async t => {
  let fault = "";
  mockDocker(t, ({ runId }) => {
    const ok = JSON.stringify([runId, ["text", true], ["syntax", true]]) + "\n";
    switch (fault) {
      case "missing": return { stdout: "" };
      case "duplicate": return { stdout: ok + ok };
      case "old": return { stdout: ok.replace(runId, "old") };
      case "counts": return { stdout: '{"tests":2,"passed":2}\n' };
      case "incomplete": return { stdout: JSON.stringify([runId, ["text", true]]) + "\n" };
      case "order": return { stdout: JSON.stringify([runId, ["syntax", true], ["text", true]]) + "\n" };
      case "kind": return { stdout: ok.replace("syntax", "document") };
      default: return { stdout: ok, stderr: "private diagnostic" };
    }
  });
  for (fault of ["missing", "duplicate", "old", "counts", "incomplete", "order", "kind", "stderr"]) {
    await assert.rejects(checkSource(sha, "a.js", "ok();\n", signal), /^Error: Invalid static check result$/);
  }
});

test("invalid revisions, unsupported paths, oversized text and cancellation never start Docker", async t => {
  const calls = mockDocker(t);
  for (const path of ["../a.ts", ".github/a.md", "sub/../a.md", "x.py", "a.js\n", "x.tsx"]) {
    await assert.rejects(checkSource(sha, path, "ok\n", signal), /Invalid static check input/);
  }
  for (const value of ["HEAD", "0".repeat(40), "a".repeat(39)]) {
    await assert.rejects(checkSource(value, "x.md", "ok\n", signal), /Invalid static check input/);
  }
  for (const value of ["\ud800", "あ".repeat(10923)]) {
    await assert.rejects(checkSource(sha, "x.md", value, signal), /Invalid static check input/);
  }
  await assert.rejects(checkSource(sha, "x.md", "ok\n", AbortSignal.abort()), /CI interrupted/);
  assert.deepEqual(calls, []);
});
