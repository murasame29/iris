import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import type { Report } from "../ci/verify.ts";
import { fixture, fixtureSha, githubFromEnv, type Read, type ReadResult } from "../identity/github.ts";
import { localInference, prompt } from "../harness/codex-local.ts";
import { crewLive } from "../harness/crew-live.ts";
import { runWithSource } from "../harness/crew-local.ts";
import { probeKiro, type KiroResult } from "../harness/kiro.ts";
import type { Input } from "../../packages/harness/index.ts";
import { dispatchFixture, type FixtureDriver, type Grant } from "../harness/fixture-driver.ts";
import { createRun } from "../lifecycle/run.ts";

type Scenario = "success" | "exhaust" | "cancel" | "revoke";
type Harness = "fixed" | "kiro-cli" | "codex-acp" | "crew-local" | "crew-kas";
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

export function controller(scenario: Scenario, read: (actor: "A") => Promise<ReadResult>, repair?: FixtureDriver, codex = false, grant?: Grant) {
  assert.ok(!(repair && codex) && (!(repair || codex) || scenario === "success"), "A model cannot be used for retry or cancellation tests");
  const taskId = randomUUID();
  const runId = randomUUID();
  const seen = new Set<string>();
  let attempt = 0;
  let lastPush = -1;
  let phase: "ci" | "sandbox" | "editing" | "closed" = "ci";
  let repairSha: string | undefined;
  let restoreSha: string | undefined;
  let patch: string | undefined;
  let run: ReturnType<typeof createRun> | undefined;

  // Runner startup may take longer than a grant remains valid. Never reuse the
  // earlier edit decision for a push, including the first imported revision.
  async function beforePush() {
    assert.ok(phase === "ci" && lastPush < attempt, "Unexpected internal push request");
    lastPush = attempt;
    if (!(await read("A")).ok) {
      run?.revoke();
      phase = "closed";
      return "stop";
    }
    return "push";
  }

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
    if ((repair || codex) && attempt > 0) {
      run.cancel();
      return "stop";
    }
    repairSha = job.sha;
    phase = "sandbox";
    if (scenario === "cancel") return "cancel";
    attempt++;
    return scenario === "exhaust" ? "fail-" + attempt : codex ? "codex-local" : "fix";
  }

  async function ready(line: string, signal = new AbortController().signal) {
    assert.ok(run && run.state === "repair" && phase === "sandbox");
    phase = "closed";
    const ready = /^sandbox-ready ([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}) ([a-f0-9]{40}) ([0-9]{13})$/.exec(line);
    const deadline = Number(ready?.[3]);
    if (!ready || ready[2] !== repairSha || deadline <= Date.now() || deadline > Date.now() + 600_000
        || signal.aborted) {
      run.cancel();
      return "stop";
    }
    if (scenario === "cancel") {
      run.cancel();
      return "cancel";
    }
    async function current() {
      if (signal.aborted || Date.now() >= deadline || run?.state !== "repair") return false;
      if (!(await read("A")).ok) {
        run.revoke();
        return false;
      }
      return !signal.aborted && Date.now() < deadline && run.state === "repair";
    }
    let decision = "proceed";
    if (repair) {
      assert.equal(attempt, 1, "Model retries are disabled");
      const proposed = await dispatchFixture(repair, {
        sandboxUid: ready[1], sha: ready[2], deadline,
      }, current, signal, grant);
      if (!proposed) {
        run.cancel();
        return "stop";
      }
      decision = "model " + Buffer.from(proposed).toString("base64");
    } else if (!await current()) return "stop";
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
    const expected = { success: "succeeded", exhaust: "failed", cancel: "cancelled", revoke: "revoked" } as const;
    assert.equal(run.state, expected[scenario]);
    assert.equal(attempt, { success: 1, exhaust: 2, cancel: 0, revoke: 1 }[scenario]);
    const artifact = await run.artifact(async () => (await read("A")).ok);
    if (scenario === "success") {
      assert.ok(artifact, "Artifact access denied");
      assert.ok(patch, "Missing restored patch");
      return { state: run.state, artifact: { ...artifact, patch } };
    }
    assert.equal(artifact, undefined);
    return { state: run.state, artifact: undefined };
  }
  return { beforePush, next, ready, publish, restored, finish };
}

export async function runProbe(scenario: Scenario, harness: Harness, live?: Read, sourceSha = fixtureSha, grant?: Grant) {
  assert.ok(["fixed", "kiro-cli", "codex-acp", "crew-local", "crew-kas"].includes(harness));
  assert.ok(grant === (harness === "kiro-cli" ? "kiro-cli" : harness === "crew-kas" ? "kiro-crew" : undefined),
    "The selected included-credit route requires its own explicit opt-in");
  assert.ok((scenario === "success" || harness === "fixed") && !(live && scenario === "revoke"));
  let revoked = false;
  const read: Read = live ?? (async actor => actor === "A" && !revoked
    ? { ok: true, file: fixture } : { ok: false, reason: "no_access" });
  const source = await read("A");
  assert.ok(source.ok && source.file === fixture, "Read-only access to the test fixture required");
  const other = await read("B");
  assert.ok(!other.ok && other.reason === "no_access", "B must not have access");
  console.log({ identity: live ? "GitHub App" : "simulated", harness, scenario, sourceSha });
  return controlled(scenario, harness, read, source.file, () => { revoked = true; }, grant);
}

// This single-account diagnostic has no second user and cannot select a model.
// It never creates a simulated B or satisfies the two-identity revocation test.
export async function runSingleProbe(read: () => Promise<ReadResult>, identity: "GitHub App owner" | "GitHub CLI owner" | "GitHub App member" = "GitHub App owner") {
  const source = await read();
  assert.ok(source.ok && source.file === fixture, "Could not verify the private fixture");
  console.log({ identity, otherIdentity: "not tested", harness: "fixed", sourceSha: fixtureSha });
  return controlled("success", "fixed", read, source.file);
}

function managerDriver(harness: Harness): FixtureDriver | undefined {
  if (harness === "crew-kas") return {
    harness: "kiro-crew", billing: "included",
    async run({ signal }) {
      const { candidate, startupMs, runMs, credits } = await crewLive(signal);
      console.log(JSON.stringify({ harness, edits: 1, reviews: 1, startupMs, runMs, credits }));
      return candidate;
    },
  };
  if (harness === "crew-local") return {
    harness: "kiro-crew", billing: "offline",
    async run({ signal }) {
      const started = Date.now();
      const answer = await localInference(prompt, fetch, signal);
      const candidate = await runWithSource(answer.candidate, signal);
      console.log(JSON.stringify({ harness, prompts: 1, tokens: answer.tokens, elapsedMs: Date.now() - started }));
      return candidate;
    },
  };
  if (harness === "kiro-cli") return kiroDriver(input => probeKiro("once", undefined, input));
}

export function kiroDriver(probe: (input: Input) => Promise<KiroResult>): FixtureDriver {
  return {
    harness: "kiro-cli", billing: "included",
    async run(input) {
      const started = Date.now();
      const result = await probe(input);
      console.log(JSON.stringify({ harness: "kiro-cli", engine: "v2", prompts: result.prompts,
        status: result.status, elapsedMs: Date.now() - started }));
      if (result.status === "matched" && result.prompts === 1) return result.candidate;
    },
  };
}

async function controlled(scenario: Scenario, harness: Harness, read: (actor: "A") => Promise<ReadResult>,
  file: string, revoke?: () => void, grant?: Grant) {
  const codex = harness === "codex-acp";
  const state = controller(scenario, read, managerDriver(harness), codex, grant);
  const home = mkdtempSync(join(tmpdir(), "iris-e2e-"));
  try {
    const child = spawn("bash", [join(import.meta.dirname, "../gitea/run.sh"), "--controlled"], {
      env: { HOME: home, PATH: process.env.PATH,
        ...(codex ? { IRIS_LOCAL_ACP: join(homedir(), ".local/lib/node_modules/@agentclientprotocol/codex-acp") } : {}) },
      stdio: ["pipe", "inherit", "inherit", "pipe"],
    });
    const stop = new AbortController();
    child.once("exit", () => stop.abort());
    const exit = once(child, "close");
    const feed = createInterface({ input: child.stdio[3] as Readable });
    child.stdin!.on("error", () => {}); // The exit status below is authoritative on a broken pipe.
    try {
      child.stdin!.write(Buffer.from(file).toString("base64") + "\n");
      let restoring = false, pushPending = true, pushes = 0;
      for await (const line of feed) {
        if (restoring) {
          state.restored(line);
          continue;
        }
        if (line === "before-push") {
          assert.ok(pushPending);
          if (scenario === "revoke" && pushes === 1) revoke!();
          const permission = await state.beforePush();
          child.stdin!.write(permission + "\n");
          pushPending = false;
          if (permission === "push") pushes++;
          continue;
        }
        assert.ok(!pushPending, "Missing access check before push");
        const decision = line.startsWith("sandbox-ready") ? await state.ready(line, stop.signal)
          : line === "edit-complete" ? await state.publish()
          : await state.next(parseJob(line));
        if (decision === "publish") pushPending = true;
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
  const codex = options.includes("--codex-local");
  const crew = options.includes("--crew-local");
  const kas = options.includes("--crew-included-credits");
  const models = Number(kiro) + Number(codex) + Number(crew) + Number(kas);
  assert.ok(flag === "--kind" && (scenario === "success" || scenario === "exhaust" || scenario === "cancel"
    || (scenario === "revoke" && !live)) && models <= 1 && (!models || scenario === "success")
    && options.length === models + Number(live),
    "usage: node poc/e2e/run.ts --kind [success|exhaust|cancel|revoke] [--github] [--kiro-included-credits|--codex-local|--crew-local|--crew-included-credits]");
  await runProbe(scenario, kiro ? "kiro-cli" : codex ? "codex-acp" : crew ? "crew-local" : kas ? "crew-kas" : "fixed",
    live ? githubFromEnv() : undefined, live ? process.env.IRIS_TEST_SHA : undefined, kiro ? "kiro-cli" : kas ? "kiro-crew" : undefined);
}
