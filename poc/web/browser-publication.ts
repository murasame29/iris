import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import type { LiveConfig, ReviewRun } from "./types.ts";

// Every request, including navigation, terminates in Playwright. No server or GitHub credentials.
const origin = "http://127.0.0.1:4391";
const dist = fileURLToPath(new URL("../../apps/web/dist", import.meta.url));
const launch = "1".repeat(64), session = "2".repeat(64);
const baseSha = "a".repeat(40), headSha = "b".repeat(40), head = "iris/" + "c".repeat(64);
const repoId = 42, repo = "murasame29/iris", branch = "main", path = "fixtures/add/add.js";
const ciRunId = "check-after", id = "run-reviewed";
const config: LiveConfig = { mode: "github", persistent: true, runtime: "flowers", models: ["ollama"],
  repositories: [{ id: repoId, name: repo, branch, sha: baseSha, files: [path] }] };
const reviewed: ReviewRun = {
  id, taskId: "task-add", title: "Fix addition", instruction: "Replace subtraction with addition.", sample: false,
  repository: { id: repoId, name: repo, branch, path }, persistent: true, runtime: "flowers",
  state: "succeeded", approved: false, scenario: "direct", harness: "ollama", startedAt: 1000, endedAt: 2000,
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
  const noPublish = async () => assert.equal(await page.getByRole("button", { name: /GitHub に提出|Publish to GitHub/ }).count(), 0);
  async function inspect(name: string) {
    await page.evaluate(() => document.fonts.ready.then(() => true));
    assert.ok(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll("dialog[open], .review-action, .publication-result")]
      .every(el => el.scrollWidth <= el.clientWidth + 1)), name + " overflows");
    if (dir) await page.screenshot({ path: dir + "/" + name + ".png", animations: "disabled" });
  }

  await page.goto(origin + "/#session=" + launch);
  await button("変更を確認").waitFor();
  assert.equal(new URL(page.url()).hash, "");
  await noPublish();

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
  console.log("Draft publication UI passed offline (ja/en, desktop/mobile).");
} finally { await browser.close(); }
