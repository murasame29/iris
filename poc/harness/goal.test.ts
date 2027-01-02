import assert from "node:assert/strict";
import { test } from "node:test";
import type { Input } from "../../packages/harness/index.ts";
import { goalStep, kiroGoalEditor, type GoalProgress } from "./goal.ts";

const input: Input = { instruction: "README.mdに対して全行英語にして", harness: "kiro-cli", sandboxUid: "sandbox",
  signal: new AbortController().signal, deadline: Date.now() + 600_000, sha: "a".repeat(40), reviewing() {} };
const plan = { summary: "Translate the entire README", criteria: ["Every section is in English", "Keep all links"] };
const replace = (from: number, ...lines: string[]) => ({ edits: [{ from, to: from + lines.length - 1, lines }] });
const check = (met: boolean) => ({ checks: [{ met, evidence: met ? "All sections" : "The last section is ambiguous" },
  { met: true, evidence: "No link changes" }] });
const source = "# 最初\r\n使い方\r\n説明\r\n最後\r\n";
function exercise(answers: unknown[], allow = Infinity, file = source) {
  const steps: GoalProgress[] = [], calls: string[] = [];
  let grants = 0;
  const driver = kiroGoalEditor({ path: "README.md", source: file }, async () => ++grants <= allow, s => steps.push(s),
    async (request, prompt, permit) => {
      if (!await permit(request.signal)) throw Error();
      const answer = answers[calls.length];
      calls.push(prompt);
      return typeof answer === "string" ? answer : JSON.stringify(answer);
    });
  return { driver, steps, calls, grants: () => grants };
}

test("a three-line partial translation goes back for the remaining line, then an independent content review", async () => {
  const { driver, steps, calls, grants } = exercise([plan, replace(1, "# First", "Usage", "Description"), replace(4, "Last"),
    check(false), replace(4, "Final section"), check(true)]);
  assert.deepEqual(await driver.run(input), { kind: "replacement", text: "# First\r\nUsage\r\nDescription\r\nFinal section\r\n" });
  assert.deepEqual(steps.map(s => s.stage), ["planning", "editing", "editing", "verifying", "editing", "verifying", "met"]);
  assert.deepEqual(steps.map(s => s.remaining), [4, 4, 1, 0, 0, 0, 0]);
  assert.equal(grants(), 6);
  assert.match(calls[2], /"outstandingLines":\[4\]/);
  assert.match(calls[4], /last section is ambiguous/);
  assert.equal(calls.length, 6);
  let last: GoalProgress | undefined;
  for (const step of steps) last = goalStep(step, last, step.stage === "met");
});

test("ordinary instructions also plan, verify all criteria and refine the current candidate", async () => {
  const { driver, calls, steps } = exercise([{ summary: "Improve the title and ending", criteria: ["Title", "Ending"] },
    replace(1, "New title"), check(false), replace(4, "Better ending"), check(true)]);
  const proposal = await driver.run({ ...input, instruction: "Improve the title and the ending" });
  assert.deepEqual(proposal, { kind: "replacement", text: "New title\r\n使い方\r\n説明\r\nBetter ending\r\n" });
  assert.match(calls[3], /New title/);
  assert.ok(!Object.hasOwn(steps.at(-1)!, "remaining"));
});

test("never return partial work on exhausted budget, revoked turn, repeated content, bad ranges or unsafe output", async () => {
  const sequence = Array.from({ length: 8 }, (_, i) => replace(2, "Usage " + i));
  for (const [answers, limit, count] of [
    [[plan, ...sequence], Infinity, 9],
    [[plan, replace(1, "# Title")], 2, 2],
    [[plan, replace(1, "# Title"), replace(1, "# Title")], Infinity, 3],
    [[plan, replace(1, "# Title"), replace(1, "# 最初")], Infinity, 3],
    [[plan, { edits: [...replace(1, "a").edits, ...replace(1, "b").edits] }], Infinity, 2],
    [[plan, replace(5, "Unknown line")], Infinity, 2],
    [[plan, replace(1, "a".repeat(32768))], Infinity, 2],
    [[plan, replace(2, "gho_" + "x".repeat(36))], Infinity, 2],
    [[plan, replace(2, "new\nline")], Infinity, 2],
    [[plan, replace(1, "# Title", "Usage", "Intro", "End"), { checks: [check(true).checks[0]] }], Infinity, 3],
    [[plan, { edits: [], path: "elsewhere" }], Infinity, 2],
    [[{ ...plan, summary: "ghp_" + "x".repeat(36) }], Infinity, 1],
    [["not JSON"], Infinity, 1],
  ] as const) {
    const { driver, steps, calls } = exercise([...answers], limit);
    await assert.rejects(driver.run(input), { message: "Unverified goal" });
    assert.equal(steps.at(-1)?.stage, "incomplete");
    assert.equal(calls.length, count);
    assert.doesNotMatch(JSON.stringify(steps), /gh[op]_/);
  }
});

test("a revoked or cancelled response cannot trigger a follow-up", async () => {
  const control = new AbortController();
  let asks = 0;
  const driver = kiroGoalEditor({ path: "README.md", source }, async () => true, () => {},
    async (request, _prompt, grant) => {
      assert.ok(await grant(request.signal));
      asks++;
      control.abort();
      return JSON.stringify(plan);
    });
  await assert.rejects(driver.run({ ...input, signal: control.signal }));
  await assert.rejects(driver.run({ ...input, deadline: Date.now() - 1 }));
  assert.equal(asks, 1);
});

test("RPC progress rejects replay, changed criteria, premature completion, extra fields and altered budget", () => {
  const step = { turn: 1, limit: 10, stage: "planning" as const };
  const edit = { ...plan, stage: "editing" as const, turn: 2, limit: 10 };
  assert.throws(() => goalStep(step, step));
  assert.throws(() => goalStep(edit));
  assert.throws(() => goalStep({ ...edit, stage: "met" }, edit, true));
  for (const variant of [{ summary: "New goal" }, { criteria: [] }, { limit: 11 }, { path: "test" },
    { remaining: -1 }, { stage: "met" }, { turn: 4 }]) {
    assert.throws(() => goalStep({ ...edit, turn: 3, ...variant }, edit));
  }
});
