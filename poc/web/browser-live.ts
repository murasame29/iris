import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { chromium } from "playwright";
import type { ReviewRun } from "./types.ts";
import { verifyHistory } from "./browser-history.ts";
import { withDemo } from "./server.ts";

const args = process.argv.slice(2);
const resident = args[0] === "--resident";
const persistent = resident || args[0] === "--persistent";
if (persistent) args.shift();
const flowers = args[0] === "--context";
if ((persistent && !flowers) || (flowers && args.splice(0, 2)[1] !== "admin@flowers")) throw Error("Expected --context admin@flowers");
if (new Set(args).size !== args.length || args.some(arg => !["--kiro-included-credits", "--follow-up"].includes(arg))) {
  throw Error("Invalid options");
}
const kiro = args.includes("--kiro-included-credits");
const follow = args.includes("--follow-up");
const harness = kiro ? "kiro-cli" : "ollama";
const name = "murasame29/iris";
const docs = flowers ? follow : kiro;
const path = docs ? "packages/harness/README.md" : "fixtures/add/add.js";
const before = docs ? "# 共通実行インターフェース" : "  return a - b;";
const after = docs ? "# ハーネスの共通実行インターフェース" : "  return a + b;";
const instruction = docs ? "見出しの「" + before + "」を「" + after + "」に置き換えてください。変更はこの一箇所だけにしてください。"
  : 'Fix the add function. Replace "a - b" with "a + b" and change nothing else.';

// One opt-in request per explicit step. Never log the launch capability, raw instructions, model response or a failed page.
const signal = AbortSignal.timeout(follow ? 680_000 : 420_000);
let completed: ReviewRun | undefined;
await withDemo(async url => {
  const browser = await chromium.launch();
  let stage = "launch";
  try {
    const context = await browser.newContext({ locale: "ja-JP", viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const origin = new URL(url).origin;
    const errors: string[] = [];
    page.on("pageerror", () => errors.push("browser error"));
    await context.route("**/*", route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      errors.push("unexpected request");
      return route.abort();
    });
    const label = (name: string) => page.getByLabel(name, { exact: true });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const dir = process.env.IRIS_CAPTURE_LIVE === "1" ? await mkdtemp("/tmp/iris-browser-") : undefined;
    if (dir) console.log("Screenshots", dir);
    async function capture(name: string) {
      if (!dir) return;
      await page.evaluate(() => document.fonts.ready.then(() => true));
      await page.screenshot({ path: dir + "/" + name + ".png", animations: "disabled" });
    }
    await page.goto(url);
    if (persistent) {
      await page.locator(".live-start form, .workspace").first().waitFor();
      if (await page.locator(".workspace").count()) {
        await page.locator(".past-run").waitFor();
        assert.equal(await label("追加指示").count(), 0);
        await button("新しいタスク").click();
      }
    }
    await label("リポジトリ").selectOption({ label: name });
    assert.equal(new URL(page.url()).hash, "");
    await label("ファイル").selectOption(path);
    assert.equal(await label("ハーネス").inputValue(), "ollama");
    await label("ハーネス").selectOption(harness);
    await label("依頼内容").fill(instruction);
    await fits();
    await capture("start-ja");
    async function edit(expected: string, parent?: ReviewRun) {
      stage = parent ? "follow-up" : "submit";
      const finished = page.waitForResponse(async res => {
        if (res.url() !== origin + "/api/runs" || res.request().method() !== "GET") return false;
        if (!res.ok()) return true;
        const runs = await res.json() as ReviewRun[];
        return !!runs[0] && !runs[0].archived && runs[0].id !== parent?.id && runs[0].state !== "running";
      }, { timeout: 300_000 });
      void finished.catch(() => {});
      const submitted = page.waitForResponse(res => res.url() === origin + "/api/runs" && res.request().method() === "POST");
      void submitted.catch(() => {});
      await button(parent ? "再実行" : "タスクを開始").click();
      const submittedResponse = await submitted;
      assert.equal(submittedResponse.status(), 201);
      assert.equal(submittedResponse.request().postDataJSON().parentSha, parent?.headSha);
      stage = "execution";
      const response = await finished;
      assert.equal(response.status(), 200);
      const [run] = await response.json() as ReviewRun[];
      if (run.failure) stage = run.failure;
      assert.equal(run.state, "succeeded");
      assert.equal(!!run.persistent, persistent);
      assert.equal(run.harness, harness);
      assert.equal(run.repository?.name, name);
      assert.equal(run.repository?.path, path);
      assert.equal(run.continuedFrom, parent?.headSha);
      if (parent) {
        assert.equal(run.taskId, parent.taskId);
        assert.equal(run.baseSha, parent.baseSha);
        assert.notEqual(run.headSha, parent.headSha);
      }
      assert.equal(run.checks.length, flowers ? 2 : 1);
      const check = run.checks.at(-1)!;
      const count = flowers && !docs ? 4 : 2;
      if (flowers) {
        const first = run.checks[0];
        assert.equal(run.runtime, "flowers");
        assert.equal(first.sha, parent?.headSha ?? run.baseSha);
        assert.equal(first.tests, count);
        assert.equal(first.passed, 2);
        assert.notEqual(first.runId, check.runId);
        assert.equal(first.attempt, 0);
        assert.equal(check.attempt, 1);
        console.log(JSON.stringify({ task: run.taskId, run: run.id, before: first, after: check }));
      }
      assert.ok(run.headSha && run.headSha !== run.baseSha && check.success && check.sha === run.headSha
        && check.tests === count && check.passed === count);
      stage = "diff";
      await page.locator(".range code").filter({ hasText: run.headSha.slice(0, 7) }).waitFor();
      assert.deepEqual(await page.locator(".line.removed pre").allTextContents(), [before]);
      assert.deepEqual(await page.locator(".line.added pre").allTextContents(), [expected]);
      await fits();
      return run;
    }
    let run = await edit(after);
    await capture("diff-ja");
    stage = "reload";
    await page.reload();
    await page.locator(".real-file").waitFor();
    assert.equal(await label("編集の開始点").inputValue(), "previous");
    await label("編集の開始点").selectOption("base");
    await label("編集の開始点").selectOption("previous");
    if (follow) {
      const expected = docs ? after + "（Iris）" : "  return (a + b);";
      await label("追加指示").fill(docs ? "前回変更した冒頭の見出しの末尾だけに「（Iris）」を追記してください。"
        : 'Put parentheses around the addition. Replace "a + b" with "(a + b)" exactly once.');
      run = await edit(expected, run);
      await capture("continued-ja");
    }
    const check = run.checks.at(-1)!;
    await label("言語").selectOption("en");
    await page.getByText(check.tests === 4 ? "Checks passed" : "Static checks passed", { exact: true }).first().waitFor();
    await page.locator(".tabs button").nth(1).click();
    await page.getByText(check.runId, { exact: true }).first().waitFor();
    await capture("checks-en");
    await page.setViewportSize({ width: 390, height: 844 });
    await fits();
    await capture("mobile-en");
    await page.setViewportSize({ width: 1440, height: 900 });
    stage = "review";
    await button("Review changes").click();
    await page.locator("dialog summary").click();
    assert.deepEqual(await page.locator("dialog dd").allTextContents(), [run.baseSha, ...(run.continuedFrom ? [run.continuedFrom] : []), run.headSha, check.runId]);
    // This smoke test never calls a remote write API. Approval is recorded in the selected database only.
    const approve = button(persistent ? "Approve in Iris" : "Approve locally");
    assert.equal(await approve.isEnabled(), !run.readOnly);
    if (!run.readOnly) {
      await approve.click();
      await button("View approval").waitFor({ timeout: 90_000 });
    }
    assert.deepEqual(errors, []);
    completed = { ...run, approved: !run.readOnly };
    console.log(JSON.stringify({ harness, path, base: run.baseSha, parent: run.continuedFrom, revision: run.headSha, check: check.runId,
      passed: check.passed, localApproval: await button("View approval").isVisible() }));
  } catch {
    if (persistent) console.error("Live browser test stopped at " + stage);
    throw Error("Live browser test stopped at " + stage);
  }
  finally { await browser.close(); }
}, { resident, persistent, context: flowers ? "admin@flowers" : undefined, names: [name], kiro, signal });
signal.throwIfAborted();
assert.ok(completed);
if (persistent) await verifyHistory("admin@flowers", completed, resident);
