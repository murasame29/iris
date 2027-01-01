import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import type { Report } from "../ci/verify.ts";
import { fixture, fixtureSha, githubFromEnv, type Read } from "../identity/github.ts";
import { probeKiro, type KiroResult } from "../harness/kiro.ts";
import { createRun } from "../lifecycle/run.ts";

type Scenario = "success" | "exhaust" | "cancel";
type Job = { sha: string; runId: string; jobId: string; conclusion: string; tests: number; passed: number };

// A full-index diff is deterministic for these two allowed versions of add.js.
// Reject any other content before it can be included in the authorized result.
export const expectedPatch = `diff --git a/add.js b/add.js
index 29b385181d203ecb3e293909118bd66d5321dad4..7d658310b0d95fd8c4981c2cc0fad840aebd6a20 100644
--- a/add.js
+++ b/add.js
@@ -1,3 +1,3 @@
 export function add(a, b) {
-  return a - b;
+  return a + b;
 }
`;

// Receive CI summaries over a dedicated pipe, never a job's raw output.
export function parseJob(line: string): Job {
  const job = JSON.parse(line);
  assert.match(job.sha, /^[0-9a-f]{40}$/);
  assert.match(job.runId, /^[1-9]\d*$/);
  assert.match(job.jobId, /^[1-9]\d*$/);
  assert.ok(job.tests === 2 && ((job.conclusion === "success" && job.passed === 2)
    || (job.conclusion === "failure" && job.passed === 0)));
  return job;
}

export function controller(scenario: Scenario, read: Read, repair?: () => Promise<KiroResult>) {
  assert.ok(!repair || scenario === "success", "A model cannot be used for retry or cancellation tests");
  const taskId = randomUUID();
  const runId = randomUUID();
  const seen = new Set<string>();
  let attempt = 0;
  let phase: "ci" | "sandbox" | "editing" | "closed" = "ci";
  let restoreSha: string | undefined;
  let patch: string | undefined;
  let run: ReturnType<typeof createRun> | undefined;

  async function next(job: Job) {
    if (seen.has(job.runId)) return;
    assert.equal(phase, "ci", "Unexpected CI result");
    phase = "closed";
    seen.add(job.runId);
    run ??= createRun({ taskId, runId, baseSha: job.sha });
    if (!(await read("A")).ok) {
      run.revoke();
      return "stop";
    }
    const ok = job.conclusion === "success";
    const report: Report = { sha: job.sha, runId: job.runId, tests: job.tests, passed: job.passed,
      status: ok ? "passed" : "failed", exit: ok ? 0 : 1, log: [] };
    assert.ok(run.track({ attempt, sha: job.sha, ciRunId: job.runId }));
    const event = { taskId, runId, attempt, eventId: job.jobId, report };
    const action = run.receive(event);
    assert.equal(run.receive(event), "ignored");
    console.log(JSON.stringify({ taskId, runId, attempt, sha: job.sha, ciRunId: job.runId,
      jobId: job.jobId, action, redelivery: "ignored" }));
    if (action === "succeeded") {
      restoreSha = job.sha;
      return "restore";
    }
    if (action === "failed") return "stop";
    assert.equal(action, "repair");
    if (repair && attempt > 0) {
      run.cancel();
      return "stop";
    }
    phase = "sandbox";
    if (scenario === "cancel") return "cancel";
    attempt++;
    return scenario === "exhaust" ? "fail-" + attempt : "fix";
  }

  async function ready() {
    assert.ok(run && run.state === "repair" && phase === "sandbox");
    phase = "closed";
    if (scenario === "cancel") {
      run.cancel();
      return "cancel";
    }
    if (!(await read("A")).ok) {
      run.revoke();
      return "stop";
    }
    let decision = "proceed";
    if (repair) {
      // The worker never receives CLI credentials. Only this single, exact
      // source change may enter the Pod after rechecking the owner's access.
      assert.equal(attempt, 1, "Model retries are disabled");
      const proposed = await repair();
      if (proposed.status !== "matched" || proposed.prompts !== 1
          || proposed.candidate !== fixture.replace("a - b", "a + b")) {
        run.cancel();
        return "stop";
      }
      if (!(await read("A")).ok) {
        run.revoke();
        return "stop";
      }
      decision = "kiro " + Buffer.from(proposed.candidate).toString("base64");
    }
    phase = "editing";
    return decision;
  }

  async function publish() {
    assert.ok(run && run.state === "repair" && phase === "editing");
    phase = "closed";
    if (!(await read("A")).ok) {
      run.revoke();
      return "stop";
    }
    phase = "ci";
    return "publish";
  }

  function restored(line: string) {
    const message = JSON.parse(line);
    assert.ok(restoreSha && message.sha === restoreSha && message.patch === expectedPatch,
      "Mismatched restored revision or patch");
    patch = message.patch;
    restoreSha = undefined;
  }

  async function finish() {
    assert.ok(run, "Missing CI result");
    const expected = { success: "succeeded", exhaust: "failed", cancel: "cancelled" } as const;
    assert.equal(run.state, expected[scenario]);
    assert.equal(attempt, { success: 1, exhaust: 2, cancel: 0 }[scenario]);
    const artifact = await run.artifact(async () => (await read("A")).ok);
    if (scenario === "success") {
      assert.ok(artifact, "Artifact access denied");
      assert.ok(patch, "Missing restored patch");
      return { state: run.state, artifact: { ...artifact, patch } };
    }
    assert.equal(artifact, undefined);
    return { state: run.state, artifact: undefined };
  }
  return { next, ready, publish, restored, finish };
}

async function runProbe(scenario: Scenario, live: boolean, kiro: boolean) {
  const read: Read = live ? githubFromEnv() : async actor => actor === "A"
    ? { ok: true, file: fixture } : { ok: false, reason: "no_access" };
  const source = await read("A");
  assert.ok(source.ok && source.file === fixture, "Read-only access to the test fixture required");
  const other = await read("B");
  assert.ok(!other.ok && other.reason === "no_access", "B must not have access");
  console.log({ identity: live ? "GitHub App" : "simulated", harness: kiro ? "kiro-cli" : "fixed", scenario,
    ...(live ? { sourceSha: process.env.IRIS_TEST_SHA ?? fixtureSha } : {}) });
  const state = controller(scenario, read, kiro ? async () => {
    const started = Date.now();
    const result = await probeKiro("once");
    console.log(JSON.stringify({ harness: "kiro-cli", engine: "v2", prompts: result.prompts,
      status: result.status, elapsedMs: Date.now() - started }));
    return result;
  } : undefined);
  const home = mkdtempSync(join(tmpdir(), "iris-e2e-"));
  try {
    const child = spawn("bash", [join(import.meta.dirname, "../gitea/run.sh"), "--controlled"], {
      env: { HOME: home, PATH: process.env.PATH }, stdio: ["pipe", "inherit", "inherit", "pipe"],
    });
    const exit = once(child, "close");
    const feed = createInterface({ input: child.stdio[3] as Readable });
    child.stdin!.on("error", () => {}); // The exit status below is authoritative on a broken pipe.
    try {
      child.stdin!.write(Buffer.from(source.file).toString("base64") + "\n");
      let restoring = false;
      for await (const line of feed) {
        if (restoring) {
          state.restored(line);
          continue;
        }
        const decision = line === "sandbox-ready" ? await state.ready()
          : line === "edit-complete" ? await state.publish()
          : await state.next(parseJob(line));
        if (decision === "restore") restoring = true;
        if (decision) child.stdin!.write(decision + "\n");
      }
    } finally {
      child.stdin!.end();
      const [code] = await exit;
      assert.equal(code, 0, "The disposable cluster probe failed");
    }
    console.log(JSON.stringify(await state.finish()));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [flag, scenario = "success", ...options] = process.argv.slice(2);
  const kiro = options.includes("--kiro-included-credits");
  const live = options.includes("--github");
  assert.ok(flag === "--kind" && (scenario === "success" || scenario === "exhaust" || scenario === "cancel")
    && (!kiro || scenario === "success") && options.length === Number(kiro) + Number(live),
    "usage: node poc/e2e/run.ts --kind [success|exhaust|cancel] [--github] [--kiro-included-credits]");
  await runProbe(scenario, live, kiro);
}
