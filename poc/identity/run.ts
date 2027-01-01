import assert from "node:assert/strict";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fixture, githubFromEnv, type Read } from "./github.ts";
import { task } from "./task.ts";

export async function probeIdentity(read: Read, audit: (event: object) => void,
    confirm?: () => Promise<void>, wait = () => sleep(2000), now = () => performance.now()) {
  // B must receive a repository-level denial before A reads any file.
  const b = task("B", "task-b", read, audit);
  const other = await b.request("B", "fetch");
  assert.ok(!other.ok && other.reason === "no_access", "Check both identities, the selected App installation and B's access");
  return checkMember(read, audit, true, confirm, wait, now);
}

export async function probeMember(read: Read, audit: (event: object) => void, confirm: () => Promise<void>) {
  return checkMember(read, audit, false, confirm, () => sleep(2000), () => performance.now());
}

async function checkMember(read: Read, audit: (event: object) => void, pair: boolean,
    confirm: (() => Promise<void>) | undefined, wait: () => Promise<void>, now: () => number) {
  const a = task("A", "task-a", read, audit);
  assert.ok((await a.request("A", "fetch")).ok, "A must have read-only access to the private fixture");
  if (!confirm) return { preflight: "passed" };

  assert.ok((await a.request("A", "diff")).ok);
  const push = await a.request("A", "push");
  assert.ok(!push.ok && push.reason === "read_only", "Push must be denied");
  if (pair) for (const op of ["diff", "logs", "stream", "instruct", "cancel", "retry"] as const) {
    const result = await a.request("B", op);
    assert.ok(!result.ok && result.reason === "not_owner", "B cannot use A's task");
  }

  const events = a.stream("A");
  assert.ok(!(await events.next()).done);
  await confirm();
  const start = now();
  const elapsed = () => Number((now() - start).toFixed(3));
  for (;;) {
    assert.ok(elapsed() < 60_000, "Revocation was not observed within the polling window");
    const event = await events.next();
    assert.ok(elapsed() < 60_000, "Revocation was not observed within the polling window");
    if (event.done) {
      assert.equal(event.value, "no_access", "The stream stopped, but GitHub revocation was not established");
      break;
    }
    await wait();
  }
  const detectionMs = elapsed();
  const diff = await a.request("A", "diff");
  assert.ok(!diff.ok && diff.reason === "discarded", "Stored diff must be discarded");
  const diffDeniedMs = elapsed();
  const logs = await a.request("A", "logs");
  assert.ok(!logs.ok && logs.reason === "discarded", "Stored logs must be discarded");
  return { detectionMs, diffDeniedMs, logsDeniedMs: elapsed(), streamClosed: true };
}

export async function confirmRemoval() {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await input.question("検証用リポジトリから A の閲覧権限を外し、直後に Enter を押してください。");
  } finally {
    input.close();
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const live = args[0] === "--github";
  const preflight = live && args[1] === "--preflight";
  if (args.length !== (preflight ? 2 : live ? 1 : 0)) {
    throw new Error("usage: node poc/identity/run.ts [--github [--preflight]]");
  }
  let revoked = false;
  const read: Read = live ? githubFromEnv() : async actor => actor === "A" && !revoked
    ? { ok: true, file: fixture } : { ok: false, reason: "no_access" };
  console.log(live ? "GitHub App • private test repository" : "Offline • simulated identities");
  const confirm = live ? confirmRemoval : async () => { revoked = true; };
  const result = await probeIdentity(read, event => console.log(JSON.stringify(event)), preflight ? undefined : confirm);
  console.log(JSON.stringify(preflight ? result : {
    measuredFrom: live ? "operator confirmation" : "mock revocation", ...result,
  }));
}
