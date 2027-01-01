import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("kind probes hold a per-checkout lock only while the command runs", t => {
  const dir = mkdtempSync(join(tmpdir(), "iris-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wrapper = join(dir, "with-kind.sh");
  copyFileSync(join(import.meta.dirname, "../with-kind.sh"), wrapper);
  writeFileSync(join(dir, "kind"), '#!/bin/sh\necho "kind v0.33.0 test"\n', { mode: 0o700 });
  const options = { env: { PATH: dir + ":/usr/bin:/bin" }, timeout: 5000 };
  const contend = ["-n", "-E", "42", wrapper, "true"];
  const held = spawnSync("bash", [wrapper, "flock", ...contend], options);
  assert.equal(held.status, 42, "a second probe must wait");
  const released = spawnSync("flock", contend, options);
  assert.equal(released.status, 0, "failure must release the lock");
});
