import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import type { LiveConfig, ReviewRun } from "./types.ts";

// Every request, including navigation, terminates in Playwright. No server or GitHub credentials.
const origin = "http://127.0.0.1:4391";
const dist = fileURLToPath(new URL("../../apps/web/dist", import.meta.url));
const launch = "1".repeat(64), session = "2".repeat(64);
const baseSha = createHash("sha1").update("original").digest("hex");
const headSha = createHash("sha1").update("edited").digest("hex");
const head = "iris/" + createHash("sha256").update(headSha).digest("hex");
const repoId = 42, repo = "murasame29/iris", branch = "main", path = "fixtures/add/add.js";
const ciRunId = "check-after", id = "run-reviewed";
const startedAt = Date.now() - 55_000;
const config: LiveConfig = { mode: "github", persistent: true, runtime: "flowers", models: ["ollama", "kiro-cli"],
  repositories: [{ id: repoId, name: repo, branch, sha: baseSha, files: [path, "README.md"] }] };
const reviewed: ReviewRun = {
  id, taskId: "task-add", title: "Fix addition", instruction: "Replace subtraction with addition.", sample: false,
  repository: { id: repoId, name: repo, branch, path }, persistent: true, runtime: "flowers",
  state: "succeeded", approved: false, scenario: "direct", harness: "ollama", startedAt, endedAt: startedAt + 25_000,
  baseSha, headSha, patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -2 +2 @@\n-  return a - b;\n+  return a + b;\n`,
  checks: [
    { sha: baseSha, runId: "check-before", tests: 4, passed: 2, attempt: 0, success: false },
    { sha: headSha, runId: ciRunId, tests: 4, passed: 4, attempt: 1, success: true },
  ],
};
const approve = ["/api/runs/" + id + "/approve", { headSha, ciRunId }];
const publish = ["/api/runs/" + id + "/publish", { action: "publish-draft", repoId, repo, branch, baseSha, headSha, ciRunId, head }];
const posts: unknown[] = [], errors: string[] = [];
let run = reviewed;
const dir = process.env.IRIS_CAPTURE_LIVE === "1" ? await mkdtemp("/tmp/iris-draft-") : undefined;
if (dir) console.log("Screenshots", dir);
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ locale: "ja-JP", serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
  await context.routeWebSocket("**/*", socket => { errors.push("unexpected WebSocket"); return socket.close(); });
  await context.route("**/*", async route => {
    const req = route.request(), url = new URL(req.url()), key = url.pathname;
    const reject = () => { errors.push(req.method() + " " + key); return route.abort(); };
    if (url.origin !== origin || url.search) return reject();
    if (req.method() === "GET" && (key === "/" || /^\/assets\/[\w.-]+$/.test(key))) {
      return route.fulfill({ path: dist + (key === "/" ? "/index.html" : key) });
    }
    if (key === "/api/session" && req.method() === "POST" && req.headers().authorization === "Bearer " + launch) {
      return route.fulfill({ status: 204, headers: { "X-Iris-Session": session } });
    }
    if (req.headers()["x-iris-session"] !== session) return reject();
    if (req.method() === "GET" && key === "/api/config") return route.fulfill({ json: config });
    if (req.method() === "GET" && key === "/api/runs") return route.fulfill({ json: [run] });
    if (req.method() !== "POST" || req.headers()["content-type"] !== "application/json") return reject();
    posts.push([key, req.postDataJSON()]);
    if (key === approve[0]) run = { ...reviewed, approved: true };
    else if (key === publish[0]) run = { ...reviewed, publication: { status: "created", head, number: 17 } };
    else return reject();
    return route.fulfill({ status: 204 });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  page.on("pageerror", e => errors.push(e.message));
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const goal = page.locator(".goal-progress");
  const noPublish = async () => assert.equal(await page.getByRole("button", { name: /GitHub に提出|Publish to GitHub/ }).count(), 0);
  async function inspect(name: string) {
    await page.evaluate(() => document.fonts.ready.then(() => true));
    assert.ok(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll("dialog[open], .review-action, .publication-result, .goal-progress, .live-caution")]
      .every(el => el.scrollWidth <= el.clientWidth + 1)), name + " overflows");
    if (dir) await page.screenshot({ path: dir + "/" + name + ".png", animations: "disabled" });
  }

  await page.goto(origin + "/#session=" + launch);
  await button("変更を確認").waitFor();
  assert.equal(new URL(page.url()).hash, "");
  await noPublish();

  assert.equal(await goal.count(), 0);
  const warning = page.locator(".live-caution");
  assert.match(await warning.innerText(), /Ollama を 1 回/);
  await page.getByLabel("ハーネス", { exact: true }).selectOption("kiro-cli");
  assert.match(await warning.innerText(), /240 秒.*最大 10 回.*権限.*クレジット/);

  const documentRun: ReviewRun = {
    ...reviewed, harness: "kiro-cli", phase: "model", state: "running", endedAt: undefined,
    title: "Translate README.md", instruction: "Translate this whole document to English.",
    repository: { ...reviewed.repository!, path: "README.md" }, headSha: undefined, patch: undefined,
    checks: [{ ...reviewed.checks[0], tests: 2, success: true }],
  };
  run = { ...documentRun, goal: { stage: "planning", turn: 1, limit: 10 } };
  await page.reload();
  await goal.getByText("完了条件を整理中").waitFor();
  assert.equal(await goal.locator(".goal-remaining").count(), 0);
  const plan = { limit: 10, summary: "Translate README.md and keep <code> examples.",
    criteria: ["Translate every Japanese line.", 'Keep <a href="#install">Install</a> intact.'] };
  run = { ...documentRun, goal: { ...plan, stage: "editing", turn: 2, remaining: 7 } };
  await goal.getByText("ファイルを編集中").waitFor(); // Progress arrives through normal polling.
  assert.match(await goal.innerText(), /モデル呼び出し 2\/10 回/);
  await goal.getByText("英訳の要確認箇所 7 行").waitFor();
  await goal.getByText(plan.summary, { exact: true }).waitFor();
  assert.equal(await goal.locator("li").first().isVisible(), false);
  await goal.getByText("完了条件 (2)").click();
  assert.deepEqual(await goal.locator("li").allInnerTexts(), plan.criteria);
  assert.equal(await goal.locator("a, code").count(), 0);
  const jaPlan = { ...plan, summary: "README の本文をすべて英語に翻訳する",
    criteria: ["見出し、本文、表、図の日本語を英訳する", "リンク先とコード例を保持する"] };
  run = { ...run, title: "README.md の全文英訳", instruction: "README.mdに対して全行英語にして",
    goal: { ...jaPlan, stage: "editing", turn: 3, remaining: 7 } };
  await goal.getByText(jaPlan.summary).waitFor();
  await inspect("editing-ja");

  await page.getByLabel("言語", { exact: true }).selectOption("en");
  await page.setViewportSize({ width: 360, height: 800 });
  await goal.getByText("7 lines need review").waitFor();
  await goal.getByText("Acceptance criteria (2)").waitFor();
  assert.match(await warning.innerText(), /10 model calls in 240 seconds.*access.*credits/);
  run = { ...documentRun, phase: undefined, state: "failed", failure: "incomplete", endedAt: startedAt + 51_000,
    goal: { ...plan, stage: "incomplete", turn: 10, remaining: 1 } };
  await goal.getByText("Goal not met").waitFor();
  await goal.getByText("1 line needs review").waitFor();
  assert.match(await page.locator(".transcript").innerText(), /could not verify all acceptance criteria/);
  assert.match(await goal.innerText(), /10\/10 model calls/);
  assert.equal(await button("Review changes").count(), 0);
  await noPublish();
  await inspect("incomplete-en-mobile");

  run = { ...run, goal: undefined, harness: "ollama" };
  await page.reload();
  await page.locator(".transcript").getByText(/Translation coverage or document structure/).waitFor();
  assert.equal(await goal.count(), 0);
  assert.equal(await button("Review changes").count(), 0);

  run = { ...documentRun, goal: { ...plan, stage: "verifying", turn: 5, remaining: 0 } };
  await page.reload();
  await goal.getByText("Verifying").waitFor();
  run = { ...documentRun, phase: "check", goal: { ...plan, stage: "met", turn: 5, remaining: 0 } };
  await goal.getByText("Kiro verified · checks pending").waitFor();
  assert.equal(await goal.getByText("Goal met").count(), 0);
  assert.equal(await button("Review changes").count(), 0);
  run = { ...run, state: "failed", phase: undefined, failure: "check", endedAt: startedAt + 40_000 };
  await goal.getByText("Goal not met").waitFor();
  assert.equal(await button("Review changes").count(), 0);
  run = { ...documentRun, state: "succeeded", phase: undefined, headSha, endedAt: startedAt + 48_000,
    patch: "diff --git a/README.md b/README.md\n@@ -1 +1 @@\n-# 概要\n+# Overview\n",
    checks: [...documentRun.checks, { ...reviewed.checks[1], tests: 2, passed: 2 }],
    goal: { ...plan, stage: "met", turn: 5, remaining: 0 } };
  await page.reload();
  await goal.getByText("Goal met").waitFor();
  await goal.getByText("0 lines need review").waitFor();
  await button("Review changes").waitFor();
  await inspect("met-en-mobile");
  await page.getByLabel("Language", { exact: true }).selectOption("ja");
  await goal.getByText("目標達成").waitFor();
  await page.setViewportSize({ width: 1440, height: 900 });
  run = reviewed;
  config.allowDraftPR = true;
  await page.reload();
  await button("変更を確認").waitFor();
  await noPublish(); // The server has not approved a candidate branch.
  run = { ...reviewed, publishHead: head };
  await page.reload();
  await button("GitHub に提出…").waitFor();
  await button("変更を確認").click();
  await button("Iris で承認").click();
  await button("承認内容を表示").waitFor();
  assert.deepEqual(posts, [approve]);

  run = { ...reviewed, publishHead: head };
  await page.reload();
  await button("GitHub に提出…").click();
  const ja = page.getByRole("dialog", { name: "Draft PR を作成", exact: true });
  await ja.waitFor();
  assert.ok(await ja.evaluate(el => el.clientWidth >= 560 && el.clientWidth <= 620));
  await ja.locator("summary").click();
  for (const sha of [baseSha, headSha]) await ja.getByText(sha, { exact: true }).waitFor();
  assert.ok(await button("プッシュして Draft PR を作成").isDisabled());
  await ja.getByRole("checkbox").check();
  assert.ok(await button("プッシュして Draft PR を作成").isEnabled());
  await inspect("confirm-ja");
  await button("キャンセル").click();
  await ja.waitFor({ state: "hidden" });
  assert.deepEqual(posts, [approve]);

  await page.getByLabel("言語", { exact: true }).selectOption("en");
  await page.setViewportSize({ width: 390, height: 844 });
  await button("Publish to GitHub…").click();
  const en = page.getByRole("dialog", { name: "Create draft PR", exact: true });
  await en.waitFor();
  assert.ok(await en.evaluate(el => el.clientWidth <= innerWidth - 16 && el.clientWidth >= innerWidth - 60));
  await en.locator("summary").click();
  const send = button("Push and create draft PR");
  assert.ok(await send.isDisabled());
  for (const value of [repo, branch, head]) assert.ok((await en.textContent())?.includes(value));
  await en.getByRole("checkbox").check();
  await inspect("confirm-en-mobile");
  await send.click();
  const link = page.getByRole("link", { name: "Draft PR #17", exact: true });
  await link.waitFor();
  assert.equal(await link.getAttribute("href"), "https://github.com/" + repo + "/pull/17");
  assert.equal(await link.getAttribute("target"), "_blank");
  await noPublish();
  await inspect("created-en-mobile");
  await page.reload();
  await link.waitFor();
  await noPublish();

  await page.setViewportSize({ width: 360, height: 800 });
  for (const status of ["draft_unknown", "pending"] as const) {
    run = { ...reviewed, publication: { status, head } };
    await page.reload();
    await page.locator(".publication-result").filter({ hasText: head }).waitFor();
    await noPublish();
    assert.equal(await link.count(), 0);
    await inspect(status + "-en-mobile");
  }
  assert.deepEqual(posts, [approve, publish]);
  assert.deepEqual(errors, []);
  console.log("Kiro progress and draft publication UI passed offline (ja/en, desktop/mobile).");
} finally { await browser.close(); }
