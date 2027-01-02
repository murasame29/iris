import assert from "node:assert/strict";
import childProcess, { type ExecFileOptions } from "node:child_process";
import { test } from "node:test";
import { operatorOptions } from "./connect.ts";
import { publication } from "./credentials.ts";

test("draft publication is independent of model access and requires a single explicit repository", () => {
  const prefix = ["--context", "admin@flowers"];
  const flag = "--allow-draft-pr";
  assert.equal(operatorOptions([...prefix, "lab/sample", "--kiro-included-credits"]).allowDraftPR, false);
  assert.equal(operatorOptions([...prefix, "lab/sample", "lab/other"]).allowDraftPR, false);
  assert.deepEqual(operatorOptions([...prefix, "lab/sample", flag]), {
    context: "admin@flowers", names: ["lab/sample"], kiro: false, allowDraftPR: true,
  });
  for (const args of [[flag], ["lab/sample", flag, flag], ["lab/sample", "lab/other", flag],
    ["lab/sample", "--publish"], ["https://github.com/lab/sample", flag]]) {
    assert.throws(() => operatorOptions([...prefix, ...args]));
  }
});

test("only the fixed gh token lookup can run with filtered environment, diagnostics and a bounded timeout", async t => {
  const token = "gho_" + "a".repeat(36);
  let result = token + "\n", diagnostic = "";
  const signal = new AbortController().signal;
  const command = t.mock.method(childProcess, "execFile", (name: string, args: string[], options: ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void) => {
    assert.equal(name, "gh");
    assert.deepEqual(args, ["auth", "token", "--hostname", "github.com"]);
    assert.equal(options.cwd, "/");
    assert.equal(options.signal, signal);
    assert.equal(options.timeout, 10_000);
    assert.equal(options.maxBuffer, 1024);
    assert.deepEqual(Object.keys(options.env!).sort(), ["PATH", "HOME", "GH_CONFIG_DIR", "XDG_CONFIG_HOME",
      "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "GH_PROMPT_DISABLED", "GH_NO_UPDATE_NOTIFIER",
      "GH_NO_EXTENSION_UPDATE_NOTIFIER"].sort());
    callback(null, result, diagnostic);
  });
  const stopped = { message: "GitHub credential unavailable" };
  await assert.rejects(publication.credential("17", AbortSignal.abort()), stopped);
  await assert.rejects(publication.credential("wrong", signal), stopped);
  assert.equal(command.mock.callCount(), 0);
  assert.equal(await publication.credential("17", signal), token);
  for (result of ["", token + "\n" + token, "ghp_" + "a".repeat(36), token + " "]) {
    await assert.rejects(publication.credential("17", signal), stopped);
  }
  result = diagnostic = token;
  await assert.rejects(publication.credential("17", signal), stopped);
});
