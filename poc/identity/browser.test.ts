import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanSecret, memberRun } from "./browser.ts";
import { fixture, type Read } from "./github.ts";

test("a single live member can measure revocation without inventing B or disclosing source in the audit", async () => {
  const events: object[] = [];
  let removed = false;
  const read: Read = async actor => {
    assert.equal(actor, "A");
    return removed ? { ok: false, reason: "no_access" } : { ok: true, file: fixture };
  };
  const result = await memberRun(read, async () => { removed = true; },
    async access => { assert.equal(access, read); assert.ok((await access("A")).ok); }, e => events.push(e));
  assert.equal(result.streamClosed, true);
  assert.deepEqual(events[0], { preflight: "passed", twoIdentities: "not tested" });
  assert.deepEqual(events.slice(-3).map(e => Reflect.get(e, "reason")), ["no_access", "discarded", "discarded"]);
  assert.doesNotMatch(JSON.stringify(events), /return a|ghu_|edited/);
});

test("a failed member preflight or CI never triggers removal and an outage cannot count as revocation", async () => {
  for (const phase of ["preflight", "ci", "outage"]) {
    let removed = false;
    await assert.rejects(memberRun(async () => removed || phase === "preflight" ?
      { ok: false, reason: "unavailable" } : { ok: true, file: fixture },
      async () => { removed = true; }, async () => { if (phase === "ci") throw Error(); }, () => {}));
    assert.equal(removed, phase === "outage");
  }
});

test("hidden input accepts a clean paste and rejects unrelated clipboard contents", () => {
  const key = "a".repeat(40);
  assert.equal(cleanSecret("  " + key + " "), key);
  assert.equal(cleanSecret("\x1b[200~" + key + "\x1b[201~"), key);
  for (const value of ["", "https://github.com/login/oauth/authorize", "ghp_" + key, key + "\n" + key]) {
    assert.equal(cleanSecret(value), "");
  }
});
