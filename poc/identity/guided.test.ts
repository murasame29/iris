import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, type Read } from "./github.ts";
import { guided } from "./guided.ts";

test("one account pair passes preflight and CI before the operator removes A's access", async () => {
  const steps: string[] = [];
  let revoked = false;
  const read: Read = async actor => actor === "A" && !revoked
    ? { ok: true, file: fixture } : { ok: false, reason: "no_access" };
  const result = await guided(read, async () => {
    steps.push("operator");
    revoked = true;
  }, async access => {
    assert.equal(access, read);
    assert.ok((await access("A")).ok);
    steps.push("ci");
  }, entry => {
    if ("preflight" in entry) steps.push("preflight");
    assert.doesNotMatch(JSON.stringify(entry), /return a|ghu_/);
  });
  assert.deepEqual(steps, ["preflight", "ci", "operator"]);
  assert.equal(result.streamClosed, true);
  assert.ok(result.detectionMs! <= result.logsDeniedMs!);
});

test("a failed preflight or CI run cannot prompt the operator to revoke access", async () => {
  let ci = 0, prompts = 0;
  for (const both of [true, false]) {
    const read: Read = async actor => both || actor === "A"
      ? { ok: true, file: fixture } : { ok: false, reason: "no_access" };
    await assert.rejects(guided(read, async () => { prompts++; }, async () => {
      ci++;
      throw Error("CI failed");
    }, () => {}), both ? /both identities/ : /CI failed/);
  }
  assert.equal(ci, 1);
  assert.equal(prompts, 0);
});
