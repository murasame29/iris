import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture, type Read } from "../identity/github.ts";
import { editSandbox, networkGuard } from "../sandbox/resources.ts";
import { controller, expectedPatch, kiroDriver, parseJob, runProbe } from "./run.ts";

const read: Read = async () => ({ ok: true, file: fixture });
const job = (attempt: number, success = false) => ({
  sha: String(attempt).repeat(40), runId: String(attempt + 1), jobId: String(attempt + 1),
  conclusion: success ? "success" : "failure", tests: 2, passed: success ? 2 : 0,
});

const uid = "3732c69e-384e-4c60-a555-3e9cf692cf5c";
const frame = (index = 0) => `sandbox-ready ${uid} ${job(index).sha} ${Date.now() + 60_000}`;

test("the isolated editor has a deadline, no credentials and no network server", () => {
  const deadline = new Date("2030-01-01T00:00:00Z");
  const { spec } = editSandbox(deadline);
  const pod = spec.podTemplate.spec;
  assert.equal(spec.shutdownTime, deadline.toISOString());
  assert.equal(spec.shutdownPolicy, "Delete");
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.containers.length, 1);
  assert.equal(pod.securityContext.runAsNonRoot, true);
  assert.doesNotMatch(JSON.stringify(pod), /httpd|httpGet|hostPath|secretKeyRef|serviceAccountToken/);
  const editor = pod.containers[0];
  for (const command of [editor.command, editor.readinessProbe.exec.command]) {
    assert.ok(command[2].startsWith(networkGuard("iris-editor")));
    const result = spawnSync("/bin/sh", ["-ec", "cat() { echo iris-test; }\n" + command[2]],
      { env: { PATH: "" }, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Missing iris-editor network guard/);
  }
});

test("malformed, skipped and mismatched Gitea summaries cannot start a repair", () => {
  assert.deepEqual(parseJob(JSON.stringify(job(0))), job(0));
  for (const override of [{ tests: 0 }, { passed: 2 }, { conclusion: "skipped" }, { jobId: "" },
    { sha: "main" }, { runId: "0" }, { runId: 42 }]) {
    assert.throws(() => parseJob(JSON.stringify({ ...job(0), ...override })));
  }
});

test("a successful run restores only its tested SHA and revalidates disclosure", async () => {
  let authorized = true;
  const run = controller("success", async actor => authorized ? read(actor) : { ok: false, reason: "no_access" });
  assert.equal(await run.next(job(0)), "fix");
  assert.equal(await run.next(job(0)), undefined);
  assert.equal(await run.ready(frame()), "proceed");
  assert.equal(await run.publish(), "publish");
  assert.equal(await run.next(job(1, true)), "restore");
  await assert.rejects(run.finish(), /Missing restored patch/);
  const restored = JSON.stringify({ sha: job(1).sha, patch: expectedPatch });
  assert.throws(() => run.restored(JSON.stringify({ sha: job(0).sha, patch: expectedPatch })));
  assert.throws(() => run.restored(JSON.stringify({ sha: job(1).sha, patch: "unexpected content" })));
  run.restored(restored);
  assert.throws(() => run.restored(restored));
  const { artifact } = await run.finish();
  assert.equal(artifact?.sha, job(1).sha);
  assert.equal(artifact?.patch, expectedPatch);
  authorized = false;
  await assert.rejects(run.finish(), /Artifact access denied/);
});

test("a failed permission check prevents the edit even after a valid CI failure", async () => {
  const run = controller("success", async () => ({ ok: false, reason: "unavailable" }));
  assert.equal(await run.next(job(0)), "stop");
  await assert.rejects(run.finish());
});

test("a second failed edit and cancellation cannot yield an artifact", async () => {
  const run = controller("exhaust", read);
  assert.equal(await run.next(job(0)), "fail-1");
  assert.equal(await run.ready(frame()), "proceed");
  assert.equal(await run.publish(), "publish");
  assert.equal(await run.next(job(1)), "fail-2");
  assert.equal(await run.ready(frame(1)), "proceed");
  assert.equal(await run.publish(), "publish");
  assert.equal(await run.next(job(2)), "stop");
  assert.deepEqual(await run.finish(), { state: "failed", artifact: undefined });
  const cancelled = controller("cancel", read);
  assert.equal(await cancelled.next(job(0)), "cancel");
  assert.equal(await cancelled.ready(frame()), "cancel");
  assert.deepEqual(await cancelled.finish(), { state: "cancelled", artifact: undefined });
});

test("neither the edit nor its publication can be skipped or repeated", async () => {
  const run = controller("success", read);
  await assert.rejects(run.ready(frame()));
  await assert.rejects(run.publish());
  assert.equal(await run.next(job(0)), "fix");
  await assert.rejects(run.next(job(1, true)));
  await assert.rejects(run.publish());
  assert.equal(await run.ready(frame()), "proceed");
  await assert.rejects(run.ready(frame()));
  await assert.rejects(run.next(job(1, true)));
  assert.equal(await run.publish(), "publish");
  await assert.rejects(run.publish());
  assert.equal(await run.next(job(1, true)), "restore");
  await assert.rejects(run.next(job(2, true)));
  run.restored(JSON.stringify({ sha: job(1).sha, patch: expectedPatch }));
  assert.equal((await run.finish()).state, "succeeded");
});

test("revocation during the edit or CI blocks execution and restoration", async () => {
  for (const when of ["pending", "edited", "tested"]) {
    let authorized = true;
    const run = controller("success", async actor => authorized ? read(actor) : { ok: false, reason: "no_access" });
    assert.equal(await run.next(job(0)), "fix");
    if (when !== "pending") assert.equal(await run.ready(frame()), "proceed");
    if (when === "tested") assert.equal(await run.publish(), "publish");
    authorized = false;
    const decision = when === "tested" ? await run.next(job(1, true))
      : when === "edited" ? await run.publish() : await run.ready(frame());
    assert.equal(decision, "stop");
    await assert.rejects(run.next(job(2, true)));
    await assert.rejects(run.finish());
  }
});

test("missing GitHub identities and invalid input cannot launch a cluster or leave a copy", t => {
  const temp = mkdtempSync(join(tmpdir(), "iris-input-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const env = { PATH: "/usr/bin:/bin", HOME: temp, TMPDIR: temp };
  const missing = spawnSync(process.execPath, [join(import.meta.dirname, "run.ts"), "--kind", "success", "--github"], {
    env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 5000,
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /both GitHub App test identities/);
  for (const input of ["", "d3JvbmcK\n"]) {
    const path = join(temp, "stdin");
    writeFileSync(path, input);
    const fd = openSync(path, "r");
    rmSync(path);
    const result = spawnSync("/bin/bash", [join(import.meta.dirname, "../gitea/run.sh"), "--controlled"], {
      env, stdio: [fd, "pipe", "pipe"], encoding: "utf8", timeout: 5000,
    });
    closeSync(fd);
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /kind:|docker:/);
    assert.deepEqual(readdirSync(temp), []);
  }
});

test("a model edit is single-use, reauthorized and limited to the exact fixture repair", async () => {
  const fixed = fixture.replace("a - b", "a + b");
  let calls = 0;
  const solve = async () => {
    calls++;
    return { status: "matched" as const, prompts: 1, candidate: fixed };
  };
  for (const mode of ["cancel", "exhaust"] as const) assert.throws(() => controller(mode, read, kiroDriver(solve)));
  const run = controller("success", read, kiroDriver(solve), false, "kiro-cli");
  assert.equal(await run.next(job(0)), "fix");
  assert.equal(await run.next(job(0)), undefined);
  assert.equal(calls, 0);
  assert.equal(await run.ready(frame()), "model " + Buffer.from(fixed).toString("base64"));
  await assert.rejects(run.ready(frame()));
  assert.equal(await run.publish(), "publish");
  assert.equal(await run.next(job(1)), "stop");
  await assert.rejects(run.ready(frame()));
  assert.equal(calls, 1);
});

test("tool use, missing or unexpected output, or mid-prompt revocation blocks the edit", async () => {
  for (const failure of ["denied", "mismatch", "revoked", "multiple", "missing"]) {
    let active = true;
    const run = controller("success", async actor => active ? read(actor) : { ok: false, reason: "no_access" },
      kiroDriver(async () => {
        active = failure !== "revoked";
        return { status: failure === "denied" ? "denied" : "matched", prompts: failure === "multiple" ? 2 : 1,
          candidate: failure === "missing" ? undefined : failure === "mismatch" ? "dummy-secret"
            : fixture.replace("a - b", "a + b") };
      }), false, "kiro-cli");
    assert.equal(await run.next(job(0)), "fix");
    assert.equal(await run.ready(frame()), "stop");
    await assert.rejects(run.publish());
    await assert.rejects(run.finish());
  }
});

test("ambiguous flags and other scenarios cannot opt into a Kiro request", () => {
  const flag = "--kiro-included-credits";
  for (const args of [["cancel", flag], ["exhaust", flag], ["success", flag, flag],
    ["success", "--codex-local", flag], ["success", "--crew-local", "--codex-local"],
    ["revoke", "--github"], ["revoke", "--codex-local"], ["cancel", "--crew-local"], ["success", "--kiro"], ["success", flag, "--other"]]) {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "run.ts"), "--kind", ...args],
      { env: { HOME: "/nonexistent", PATH: "/nonexistent" }, encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /usage: node poc\/e2e\/run.ts/);
    assert.equal(result.stdout, "");
  }
});

test("a second authorization after Runner startup can block both import and corrected commits", async () => {
  let active = false;
  const access: Read = async actor => active ? read(actor) : { ok: false, reason: "no_access" };
  const denied = controller("success", access);
  assert.equal(await denied.beforePush(), "stop");
  await assert.rejects(denied.beforePush());
  active = true;
  const run = controller("revoke", access);
  assert.equal(await run.beforePush(), "push");
  await assert.rejects(run.beforePush());
  assert.equal(await run.next(job(0)), "fix");
  assert.equal(await run.ready(frame()), "proceed");
  await assert.rejects(run.beforePush());
  assert.equal(await run.publish(), "publish");
  active = false;
  assert.equal(await run.beforePush(), "stop");
  active = true;
  await assert.rejects(run.beforePush());
  await assert.rejects(run.next(job(1, true)));
  assert.deepEqual(await run.finish(), { state: "revoked", artifact: undefined });
});

test("the local Codex Sandbox cannot run a second inference on CI retry or redelivery", async () => {
  const run = controller("success", read, undefined, true);
  assert.equal(await run.next(job(0)), "codex-local");
  assert.equal(await run.next(job(0)), undefined);
  assert.equal(await run.ready(frame()), "proceed");
  assert.equal(await run.publish(), "publish");
  assert.equal(await run.next(job(1)), "stop");
  await assert.rejects(run.ready(frame()));
});

test("a missing or mismatched credit grant or Sandbox identity blocks a prompt", async () => {
  let calls = 0;
  const driver = kiroDriver(async () => { calls++; throw Error("unexpected prompt"); });
  for (const info of ["sandbox-ready", frame().replace(uid, "unknown"), frame(1),
    frame().replace(/\d{13}$/, "1000000000000"), frame() + " extra"]) {
    const run = controller("success", read, driver, false, "kiro-cli");
    await run.next(job(0));
    assert.equal(await run.ready(info), "stop");
    await assert.rejects(run.publish());
  }
  for (const grant of [undefined, "kiro-crew"] as const) {
    const run = controller("success", read, driver, false, grant);
    await run.next(job(0));
    assert.equal(await run.ready(frame()), "stop");
    await assert.rejects(runProbe("success", "kiro-cli", read, undefined, grant), /explicit opt-in/);
  }
  await assert.rejects(runProbe("success", "crew-kas", read), /explicit opt-in/);
  assert.equal(calls, 0);
});

test("the manager delivers the Sandbox UID and failed SHA and drops a late repair on abort", async () => {
  const stop = new AbortController();
  let received = false;
  const driver = kiroDriver(async input => {
    received = input.sandboxUid === uid && input.sha === job(0).sha;
    stop.abort();
    return { status: "matched", prompts: 1, candidate: fixture.replace("a - b", "a + b") };
  });
  const run = controller("success", read, driver, false, "kiro-cli");
  await run.next(job(0));
  assert.equal(await run.ready(frame(), stop.signal), "stop");
  assert.ok(received);
  await assert.rejects(run.publish());
});
