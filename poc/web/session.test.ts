import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withTestDatabase } from "../../packages/tasks/test-database.ts";
import { taskStore } from "../../packages/tasks/store.ts";
import { CleanupError, type checkFixture } from "../ci/isolated.ts";
import { createSession } from "./session.ts";

const integration = { skip: !process.env.IRIS_TEST_DATABASE_URL && "set IRIS_TEST_DATABASE_URL" };
const input = { harness: "codex-acp", instruction: "加算の修正", scenario: "direct" } as const;
const check: typeof checkFixture = async (sha, source) => {
  const ok = source.includes("a + b");
  return { sha, runId: randomUUID(), tests: 2, passed: ok ? 2 : 0, exit: 0,
    status: ok ? "passed" : "failed", log: ["private diagnostic"] };
};

async function finished(session: ReturnType<typeof createSession>, id: string) {
  const limit = Date.now() + 10_000;
  while (Date.now() < limit) {
    const run = session.list().find(r => r.id === id);
    if (run?.endedAt !== undefined) return run;
    await delay(10);
  }
  throw Error("Run did not finish");
}

test("the local session serializes real Git repairs and approves only the latest verified Task revision", integration, async () => {
  await withTestDatabase(async pool => {
    const session = createSession(pool, check);
    try {
      assert.equal(await session.start({ ...input, taskId: "unknown" }), undefined);
      assert.equal(await session.start({ ...input, instruction: " " }), undefined);
      const [firstId, duplicate] = await Promise.all([session.start(input), session.start(input)]);
      assert.ok(firstId);
      assert.equal(duplicate, undefined);
      const first = await finished(session, firstId);
      assert.equal(first.state, "succeeded");
      assert.equal(first.instruction, input.instruction);
      assert.equal(first.sample, false);
      assert.match(first.patch!, /\+  return a \+ b;/);
      assert.deepEqual(first.checks.map(c => c.success), [false, true]);
      assert.equal(await session.cancel(firstId), false);
      const id = await session.start({ ...input, taskId: first.taskId, harness: "kiro-crew",
        instruction: "もう一度確認", scenario: "retry" });
      assert.ok(id);
      assert.equal(await session.approve(first.id, first.headSha!, first.checks[1].runId), false);
      const next = await finished(session, id);
      assert.equal(next.state, "succeeded");
      assert.equal(next.title, input.instruction);
      assert.equal(next.instruction, "もう一度確認");
      assert.equal(next.sample, false);
      assert.equal(next.taskId, first.taskId);
      assert.equal(next.baseSha, first.baseSha);
      assert.notEqual(next.headSha, first.headSha);
      assert.deepEqual(next.checks.map(c => c.success), [false, false, true]);
      assert.deepEqual(session.list().map(r => r.id), [id, firstId]);
      const ci = next.checks[2].runId;
      const sha = next.headSha!;
      assert.equal(await session.approve(id, first.headSha!, ci), false);
      assert.equal(await session.approve(id, sha, first.checks[1].runId), false);
      next.approved = true;
      next.checks[2].passed = 0;
      assert.equal(session.list()[0].approved, false);
      const approved = await Promise.all([session.approve(id, sha, ci), session.approve(id, sha, ci)]);
      assert.equal(approved.filter(Boolean).length, 1);
      assert.equal(await session.approve(id, sha, ci), false);
      assert.equal(session.list()[0].approved, true);
      assert.ok(!JSON.stringify(session.list()).includes("private diagnostic"));
      const row = await taskStore(pool).getRun({ ownerId: "local-owner", taskId: first.taskId, runId: id });
      assert.equal(row?.sha, sha);
      assert.equal(row?.harness, "kiro-crew");
    } finally { await session.close(); }
  });
});

test("only the startup Task is a sample and each follow-up preserves the exact user instruction", integration, async () => {
  await withTestDatabase(async pool => {
    const session = createSession(pool, check);
    const instruction = "加算関数の不具合を修正";
    try {
      const external = { ...input, sample: true };
      assert.equal(await session.start(external), undefined);
      const id = await session.startSample();
      assert.ok(id);
      const original = await finished(session, id);
      assert.equal(original.title, instruction);
      assert.equal(original.instruction, instruction);
      assert.equal(original.sample, true);
      assert.equal(await session.startSample(), undefined);
      const followUp = "  再確認してください。\nPlease keep the comments.  ";
      const next = await session.start({ ...input, taskId: original.taskId, instruction: followUp });
      assert.ok(next);
      const reply = await finished(session, next);
      assert.equal(reply.sample, true);
      assert.equal(reply.title, original.title);
      assert.equal(reply.instruction, followUp);
      const ref = { ownerId: "local-owner", taskId: original.taskId, runId: next };
      const store = taskStore(pool);
      assert.equal((await store.getRequest(ref))?.instruction, followUp);
      assert.equal(await store.getRequest({ ...ref, ownerId: "other" }), undefined);
      assert.ok(!Object.hasOwn((await store.getRun(ref))!, "instruction"));
      const ordinary = await session.start({ ...input, instruction });
      assert.ok(ordinary);
      assert.equal((await finished(session, ordinary)).sample, false);
      reply.instruction = "mutated";
      assert.deepEqual(session.list().map(r => r.instruction), [instruction, followUp, instruction]);
    } finally { await session.close(); }
  });
});

test("immediate cancellation matches PostgreSQL even before the first claim", integration, async () => {
  await withTestDatabase(async pool => {
    const session = createSession(pool, async (_sha, _source, signal) => {
      await delay(5000, undefined, { signal });
      throw Error("unexpected completion");
    });
    try {
      const id = await session.start(input);
      assert.ok(id);
      assert.equal(await session.cancel(id), true);
      const run = await finished(session, id);
      assert.equal(run.state, "cancelled");
      const db = await taskStore(pool).getRun({ ownerId: "local-owner", taskId: run.taskId, runId: id });
      assert.equal(db?.state, "cancelled");
      assert.equal(await session.cancel(id), false);
    } finally { await session.close(); }
  });
});

test("shutdown and cancellation await CI teardown and report unconfirmed cleanup as failure", integration, async () => {
  await withTestDatabase(async pool => {
    for (const action of ["cancel", "close", "cleanup-error"]) {
      const entered = Promise.withResolvers<void>();
      const interrupted = Promise.withResolvers<void>();
      const cleanup = Promise.withResolvers<void>();
      const session = createSession(pool, async (_sha, _source, signal) => {
        signal.addEventListener("abort", () => interrupted.resolve(), { once: true });
        entered.resolve();
        await cleanup.promise;
        if (action === "cleanup-error") throw new CleanupError("private diagnostic");
        throw Error("private diagnostic");
      });
      try {
        const id = await session.start({ ...input, harness: "kiro-cli" });
        assert.ok(id);
        await entered.promise;
        const done = action === "close" ? session.close() : session.cancel(id);
        await interrupted.promise;
        assert.equal(session.list()[0].endedAt, undefined);
        assert.equal(await session.start(input), undefined);
        cleanup.resolve();
        await done;
        const run = await finished(session, id);
        assert.equal(run.state, action === "cleanup-error" ? "failed" : "cancelled");
        assert.equal(run.patch, undefined);
        assert.ok(!JSON.stringify(run).includes("private diagnostic"));
        assert.equal(await session.approve(id, run.baseSha, "ci"), false);
      } finally {
        cleanup.resolve();
        await session.close();
      }
      assert.equal(await session.start(input), undefined);
    }
  });
});

test("failed checks release their Git directories and cannot exceed the session limit", integration, async () => {
  await withTestDatabase(async pool => {
    const session = createSession(pool, async () => { throw Error("private diagnostic"); });
    const previous = process.env.TMPDIR;
    const root = mkdtempSync(join(tmpdir(), "iris-web-test-"));
    process.env.TMPDIR = root;
    try {
      for (let i = 0; i < 20; i++) {
        const id = await session.start(input);
        assert.ok(id);
        const run = await finished(session, id);
        assert.equal(run.state, "failed");
        assert.equal(run.patch, undefined);
        assert.deepEqual(readdirSync(root), []);
      }
      assert.equal(await session.start(input), undefined);
      assert.equal(session.list().length, 20);
      assert.ok(!JSON.stringify(session.list()).includes("private diagnostic"));
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
      await session.close();
      rmSync(root, { force: true, recursive: true });
    }
  });
});
