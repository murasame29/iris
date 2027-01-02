import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync,
  writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { checkWorker, editWorker } from "./worker.ts";

const nonce = randomUUID();
const path = "fixtures/add/add.js";
const source = readFileSync(new URL("../../fixtures/add/add.js", import.meta.url), "utf8");
const fixed = source.replace("a - b", "a + b");
const edit = { nonce, path, source, before: "a - b", after: "a + b" };

// Use private descriptors for all three streams. No kubectl, cluster, model or network is required.
function runner(t: TestContext, worker: string) {
  const root = mkdtempSync(join(tmpdir(), "iris-flowers-worker-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stdin = join(root, "in"), stdout = join(root, "out"), stderr = join(root, "err");
  return (input: object, expected?: object, prepare?: (cwd: string) => void) => {
    const cwd = mkdtempSync(join(root, "work-"));
    prepare?.(cwd);
    writeFileSync(stdin, Buffer.isBuffer(input) ? input : JSON.stringify(input) + "\n", { mode: 0o600 });
    const fds = [openSync(stdin, "r"), openSync(stdout, "w", 0o600), openSync(stderr, "w", 0o600)];
    try {
      const result = spawnSync(process.execPath, [
        "--permission", "--allow-fs-read=" + cwd, "--allow-fs-write=" + cwd,
        "--input-type=module", "--experimental-vm-modules", "--no-warnings", "-e", worker,
      ], { cwd, env: {}, stdio: fds, timeout: 5000, killSignal: "SIGKILL" });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      assert.equal(readFileSync(stderr, "utf8"), "");
      assert.equal(result.status, expected ? 0 : 1);
      assert.equal(readFileSync(stdout, "utf8"), expected ? JSON.stringify(expected) + "\n" : "");
      if (expected) {
        const request = Buffer.isBuffer(input) ? JSON.parse(input.toString()) : input;
        const file = join(cwd, "workspace", request.path);
        assert.ok(lstatSync(file).isFile());
        assert.equal(lstatSync(file).mode & 0o077, 0);
        assert.equal(readFileSync(file, "utf8"), "text" in expected ? expected.text : request.source);
      }
    } finally { fds.forEach(fd => closeSync(fd)); }
  };
}

test("one exact literal replacement preserves UTF-8, line endings and replacement metacharacters", t => {
  const run = runner(t, editWorker);
  run(Buffer.from(JSON.stringify(edit)), { nonce, text: fixed });
  run({ ...edit, path: "docs/a.md", source: "前\r\n後\r\n", before: "後", after: "$&$1" },
    { nonce, text: "前\r\n$&$1\r\n" });
  run({ ...edit, source: "abcdef", before: "bcd", after: "" }, { nonce, text: "aef" });
});

test("whole-file candidates preserve exact bytes and require a separate, bounded edit record", t => {
  const run = runner(t, editWorker);
  const source = "## Notes\r\n\r\n".repeat(1300);
  const candidate = source.replaceAll("Notes", "修正 $&");
  const record = { nonce, path: "README.md", source, candidate };
  run(record, { nonce, text: candidate });
  const escaped = "\x02".repeat(32768);
  run({ ...record, source: "\x01".repeat(32768), candidate: escaped }, { nonce, text: escaped });
  for (const change of [
    { candidate: source }, { candidate: null }, { candidate: 1 }, { before: "Notes" }, { after: "new" },
    { before: "Notes", after: "new" }, { extra: true }, { path: "../README.md" },
  ]) run({ ...record, ...change });
  for (const bad of ["", "x\0", "\udfff", "あ".repeat(10923), "Bearer " + "B".repeat(36), "ghp_" + "C".repeat(36)]) {
    run({ ...record, source: bad });
    run({ ...record, candidate: bad });
  }
  runner(t, checkWorker)(record);
});

test("ambiguous, missing, unchanged, malformed or oversized edits exit silently", t => {
  const run = runner(t, editWorker);
  for (const change of [
    { source: "aaa", before: "aa" }, { source: source + source }, { before: "" }, { before: "missing" },
    { after: edit.before }, { before: source, after: "" }, { after: "\0" }, { source: source + "\0" },
    { after: "\ud800" }, { after: "文".repeat(2731) }, { source: "z".repeat(8193), before: "z".repeat(8193) },
    { source: "A" + "x".repeat(32767), before: "A", after: "AB" }, { before: 1 }, { after: undefined },
  ]) run({ ...edit, ...change });
});

test("the two real addition cases are restricted to the exact fixture and its known correction", t => {
  const run = runner(t, checkWorker);
  run({ nonce, path, source }, { nonce, tests: 4, passed: 2 });
  run({ nonce, path, source: fixed }, { nonce, tests: 4, passed: 4 });
  for (const unknown of [fixed + "\n", "export const add = (a, b) => a + b;\n",
    fixed + 'throw Error("private diagnostic");\n', fixed + 'console.log("fake pass");\n']) {
    run({ nonce, path, source: unknown }, { nonce, tests: 4, passed: 2 });
  }
  run({ nonce, path: "src/add.js", source }, { nonce, tests: 2, passed: 2 });
});

test("the shared text and format checks parse ordinary modules without linking or running them", t => {
  const run = runner(t, checkWorker);
  for (const [file, data, passed] of [
    ["notes.md", "# 日本語\n\n~~~js\nhello\n~~~\n", 2], ["readme.md", "```ts\nnot closed\n", 1],
    ["notes.txt", "text\r\n", 2], ["notes.txt", "text", 1], ["notes.txt", "a\0b\n", 0],
    ["file.txt", "<<<<<<< HEAD\n", 1], ["sample.js", "const x: number = 2;\n", 1],
    ["lib/main.ts", 'import "missing-module";\nenum Color { Blue }\nthrow Error("do not run");\n', 2],
    ["lib/main.ts", "const x: = 2;\n", 1], ["lib/main.js", 'await import("./missing.js");\nprocess.exit(9);\n', 2],
  ] as const) run({ nonce, path: file, source: data }, { nonce, tests: 2, passed });
});

test("both workers require one bounded canonical UTF-8 record with exactly the agreed fields", t => {
  for (const [worker, data] of [[editWorker, edit], [checkWorker, { nonce, path, source }]] as const) {
    const run = runner(t, worker);
    const line = JSON.stringify(data);
    for (const broken of [
      { ...data, nonce: "wrong" }, { ...data, path: "../file.txt" }, { ...data, path: ".github/test.md" },
      { ...data, path: "script.sh" }, { ...data, source: "あ".repeat(10923) }, { ...data, passed: 4 },
      Buffer.from(line + "\n" + line), Buffer.from('{"nonce":"duplicate",' + line.slice(1)),
      Buffer.from('{"source":"private incomplete'), Buffer.alloc(320 * 1024 + 1, 32),
      Buffer.concat([Buffer.from(line.slice(0, -1) + ',"unknown":"'), Buffer.of(255), Buffer.from('"}')]),
    ]) run(broken);
  }
});

test("workers refuse a pre-existing workspace or symlink instead of reusing a previous file", t => {
  for (const [worker, data] of [[editWorker, edit], [checkWorker, { nonce, path, source }]] as const) {
    const run = runner(t, worker);
    for (const link of [true, false]) {
      let sentinel = "";
      run(data, undefined, cwd => {
        const target = join(cwd, link ? "other" : "workspace");
        mkdirSync(target);
        if (link) symlinkSync(target, join(cwd, "workspace"));
        sentinel = join(target, "existing.txt");
        writeFileSync(sentinel, "untouched");
      });
      assert.equal(readFileSync(sentinel, "utf8"), "untouched");
    }
  }
});
