import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { probeAcp, probeCrew } from "./probe.ts";

const fake = (js: string, timeout?: number) => probeAcp(process.execPath, ["-e", js], timeout);

test("initialize is the only request and capabilities are allowlisted", async () => {
  const result = await fake(`
    process.stdin.once("data", chunk => {
      const request = JSON.parse(chunk.toString());
      if (request.method !== "initialize" || request.params.protocolVersion !== 1 ||
          process.env.USER || process.env.GITHUB_TOKEN || process.env.KUBECONFIG ||
          process.cwd() !== process.env.HOME + "/workspace") process.exit(2);
      console.error("dummy-secret");
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "ignored" }));
      console.log(JSON.stringify({ jsonrpc: "2.0", id: 1,
        result: { protocolVersion: 1, agentInfo: { name: "dummy-secret" },
          agentCapabilities: { loadSession: true, _meta: { secret: "dummy-secret" },
            mcpCapabilities: { http: true, sse: false } } } }));
    });
  `);
  assert.deepEqual(result, { status: "initialized", protocol: 1, capabilities: ["loadSession", "mcpCapabilities.http"] });
});

test("errors, other responses and login messages never disclose raw CLI output", async () => {
  assert.deepEqual(await fake('console.log("dummy-secret")'), { status: "invalid" });
  assert.deepEqual(await fake('console.log(JSON.stringify({jsonrpc:"2.0",id:1,error:{message:"dummy-secret"}}))'), { status: "invalid" });
  assert.deepEqual(await fake('console.log(JSON.stringify({jsonrpc:"2.0",id:2,result:{}}))'), { status: "failed" });
  assert.deepEqual(await fake('console.error("You are not logged in: dummy-secret"); process.exit(1)'), { status: "auth-required" });
  assert.deepEqual(await probeAcp("/nonexistent/iris-agent", []), { status: "failed" });
});

test("bound output and execution time", async () => {
  assert.deepEqual(await fake('console.log("x".repeat(70_000))'), { status: "too-large" });
  assert.deepEqual(await fake("setInterval(() => {}, 1000)", 100), { status: "timeout" });
});

test("Crew preflight never starts a task and removes temporary config", async t => {
  const dir = mkdtempSync(join(tmpdir(), "iris-stub-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const executable = join(dir, "kirocrew");
  const trace = join(dir, "trace");
  writeFileSync(executable, `#!/bin/sh
case "$*" in
  "run --help") echo '--fresh --timeout';;
  "config set --file "*) echo "$HOME" > "${trace}";;
  "config get taskrunner.workspace_dir") pwd;;
  "config get taskrunner.test_command") echo '["node","--test","add.test.js"]';;
  "config get taskrunner.require_verification") echo True;;
  "config get hooks.auto_approve_tools") echo '[]';;
  *) exit 2;;
esac
`, { mode: 0o700 });
  assert.deepEqual(await probeCrew(executable), { status: "config-verified" });
  assert.equal(existsSync(readFileSync(trace, "utf8").trim()), false);
});
