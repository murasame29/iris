import assert from "node:assert/strict";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fixture, github, type Read } from "./github.ts";
import { task } from "./task.ts";

const live = process.argv[2] === "--github";
assert.deepEqual(process.argv.slice(2), live ? ["--github"] : [], "usage: node poc/identity/run.ts [--github]");
let revoked = false;
const env = process.env;
const read: Read = live ? github({
  repo: env.IRIS_TEST_REPO ?? "", ref: env.IRIS_TEST_SHA ?? "",
  users: {
    A: { id: env.IRIS_ID_A ?? "", token: env.IRIS_TOKEN_A ?? "" },
    B: { id: env.IRIS_ID_B ?? "", token: env.IRIS_TOKEN_B ?? "" },
  },
}) : async actor => actor === "A" && !revoked
  ? { ok: true, file: fixture } : { ok: false, reason: "no_access" };

console.log(live ? "GitHub App • private test repository" : "Offline • simulated identities");
const audit = (event: object) => console.log(JSON.stringify(event));
const a = task("A", "task-a", read, audit);
const b = task("B", "task-b", read, audit);
assert.ok((await a.request("A", "fetch")).ok, "A must have read-only access to the private fixture");
assert.ok((await a.request("A", "diff")).ok);
assert.ok(!(await a.request("A", "push")).ok);
const other = await b.request("B", "fetch");
assert.ok(!other.ok && other.reason === "no_access", "B must be authenticated and unable to read the fixture");
for (const op of ["diff", "logs", "stream", "instruct", "cancel", "retry"] as const) {
  assert.ok(!(await a.request("B", op)).ok);
}

const events = a.stream("A");
assert.ok(!(await events.next()).done);
if (live) {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await input.question("検証用リポジトリから A の閲覧権限を外し、直後に Enter を押してください。");
  } finally {
    input.close();
  }
}
const start = performance.now();
revoked = true;
for (;;) {
  const event = await events.next();
  assert.ok(performance.now() - start < 60_000, "Revocation was not observed within the polling window");
  if (event.done) {
    assert.equal(event.value, "no_access", "The stream stopped, but GitHub revocation was not established");
    break;
  }
  await sleep(2000);
}
const detectionMs = performance.now() - start;
assert.ok(!(await a.request("A", "diff")).ok);
assert.ok(!(await a.request("A", "logs")).ok);
console.log(JSON.stringify({ measuredFrom: live ? "operator confirmation" : "mock revocation",
  detectionMs: Number(detectionMs.toFixed(3)), streamClosed: true }));
