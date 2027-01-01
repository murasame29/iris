import assert from "node:assert/strict";
import { test } from "node:test";
import { dispatchFixture, type FixtureDriver } from "./fixture-driver.ts";
import { fixture } from "../identity/github.ts";

const fixed = fixture.replace("a - b", "a + b");
const binding = () => ({ sandboxUid: "sandbox-1", sha: "a".repeat(40), deadline: Date.now() + 60_000 });

test("each fixture driver accepts only the pinned candidate and a fresh final authorization", async () => {
  for (const harness of ["codex-acp", "kiro-cli", "kiro-crew"] as const) {
    const grant = harness === "codex-acp" ? undefined : harness;
    for (const mode of ["success", "extra", "revoked"]) {
      let calls = 0, checks = 0;
      const driver: FixtureDriver = { harness, billing: grant ? "included" : "offline",
        async run() { calls++; return mode === "extra" ? fixed + "// extra" : fixed; } };
      const signal = new AbortController().signal;
      const current = async () => ++checks < (grant ? 4 : 3) || mode !== "revoked";
      assert.equal(await dispatchFixture(driver, binding(), current, signal, grant),
        mode === "success" ? fixed : undefined);
      assert.equal(calls, 1);
    }
  }
});

test("a timed-out driver is stopped and drained before returning, even on a valid late answer", async () => {
  let closed = false;
  const driver: FixtureDriver = {
    harness: "kiro-crew", billing: "offline",
    async run({ signal }) {
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      await new Promise(resolve => setTimeout(resolve, 5));
      closed = true;
      return fixed;
    },
  };
  const target = { ...binding(), deadline: Date.now() + 40 };
  const result = await dispatchFixture(driver, target, async () => true, new AbortController().signal);
  assert.equal(result, undefined);
  assert.ok(closed);
});
