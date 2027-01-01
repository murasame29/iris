import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { editSandbox, kiroImage, kiroSandbox, networkGuard } from "../sandbox/resources.ts";
import { binaries, checkKiroPod, parseOffline } from "./kiro-pod.ts";

test("the Kiro Pod is isolated and has room for locally installed executables without changing the editor", () => {
  const deadline = new Date("2030-01-01T00:00:00Z");
  const { spec } = kiroSandbox(deadline).spec.podTemplate;
  const editor = editSandbox(deadline).spec.podTemplate.spec;
  assert.deepEqual(spec.volumes, [{ name: "work", emptyDir: { sizeLimit: "512Mi" } }]);
  assert.equal(editor.volumes[0].emptyDir.sizeLimit, "8Mi");
  assert.equal(spec.automountServiceAccountToken, false);
  assert.equal(spec.enableServiceLinks, false);
  assert.equal(spec.restartPolicy, "Never");
  assert.deepEqual(spec.securityContext, editor.securityContext);
  const [c] = spec.containers;
  assert.equal(c.image, kiroImage);
  assert.match(c.image, /@sha256:[a-f0-9]{64}$/);
  assert.deepEqual(c.securityContext, editor.containers[0].securityContext);
  assert.deepEqual(c.env, [{ name: "HOME", value: "/work/home" }]);
  assert.deepEqual(c.volumeMounts, [{ name: "work", mountPath: "/work" }]);
  for (const args of [c.command, c.readinessProbe.exec.command]) assert.ok(args[2].startsWith(networkGuard("iris-kiro")));
  assert.deepEqual(binaries.map(([file]) => file), ["kiro-cli", "kiro-cli-chat"]);
  for (const [, digest] of binaries) assert.match(digest, /^[a-f0-9]{64}$/);
});

test("any missing or reachable control prevents staging or using the CLI", async () => {
  for (const address of ["", "127.0.0.1", "10.244.1.9"]) {
    await assert.rejects(checkKiroPod(() => assert.fail(), address), /did not match/);
  }
  let calls = 0;
  await assert.rejects(checkKiroPod(() => { calls++; return "connected"; }, "10.244.0.3"));
  assert.equal(calls, 1);
});

test("a valid offline report proves both login gates, never a model call or a copied diagnostic", () => {
  const valid = { version: "kiro-cli 2.37.0", prompts: 0, settings: 3,
    acp: ["v2", "v3"].map(engine => ({ engine, elapsedMs: 123, status: "auth-required" })) };
  assert.deepEqual(parseOffline(JSON.stringify({ ...valid, log: "private" })), valid);
  for (const changed of [{ prompts: 1 }, { settings: 2 }, { version: "other" }, { acp: [] },
    { acp: valid.acp.toReversed() }, { acp: valid.acp.map(event => ({ ...event, status: "timeout" })) }]) {
    assert.throws(() => parseOffline(JSON.stringify({ ...valid, ...changed })));
  }
});

test("the Pod runner rejects arbitrary Kubernetes contexts and unsolicited extra flags", () => {
  for (const flags of [["--kind", "--kiro", "--cancel-after-read"], ["--kind", "--kiro-included-credits"],
    ["--kind", "--kiro", "--kiro-included-credits", "--cancel-after-read", "other"],
    ["--kind", "--codex-local", "--kiro-included-credits"], ["--kind", "--codex-local", "--cancel", "other"],
    ["--kind", "--kiro", "production"], ["--kiro"], ["--kind", "--kiro", "--model"]]) {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, "../sandbox/run.ts"), ...flags],
      { env: { PATH: "" }, encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /usage: node poc\/sandbox\/run.ts/);
  }
});
