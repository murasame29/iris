import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { withDemo } from "./server.ts";

// Binding our own server before navigating prevents this test from mutating an existing demo.
await withDemo(async origin => {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({
      viewport: { width: 1360, height: 860 }, locale: "ja-JP", permissions: ["clipboard-read", "clipboard-write"],
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("console", entry => { if (entry.type() === "error") errors.push("browser console error"); });
    page.on("pageerror", error => errors.push(error.name));
    page.on("response", response => { if (response.status() >= 400) errors.push(String(response.status())); });
    await context.route("**/*", route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      errors.push("unexpected outbound request");
      return route.abort();
    });
    const button = (name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });
    const visible = (text: string) => page.getByText(text).filter({ visible: true }).first().waitFor();
    const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const modal = page.locator("dialog");
    type Locale = "ja" | "en";
    const language = (locale: Locale) => page.locator(`select[aria-label="${locale === "ja" ? "言語" : "Language"}"]`);
    async function checkLocale(locale: Locale) {
      await language(locale).waitFor();
      assert.equal(await language(locale).inputValue(), locale);
      assert.equal(await page.evaluate(() => localStorage.getItem("iris.locale")), locale);
      await page.waitForFunction(expected => document.documentElement.lang === expected, locale);
    }
    async function switchTo(locale: Locale) {
      await language(locale === "ja" ? "en" : "ja").selectOption(locale);
      await checkLocale(locale);
    }
    async function previewEnglish() {
      await button("Review draft PR").click();
      await modal.getByRole("button", { name: "Approve locally", exact: true }).waitFor();
      await modal.locator("summary").click();
      const ids = await modal.locator("dd").allTextContents();
      await fits();
      assert.ok(await modal.evaluate(el => el.scrollWidth <= el.clientWidth));
      await page.keyboard.press("Escape");
      await modal.waitFor({ state: "detached" });
      return ids;
    }

    await page.goto(origin);
    await visible("CI 成功");
    const pending = "未送信の追加指示 — verify both cases";
    await page.getByLabel("追加指示", { exact: true }).fill(pending);
    const sibling = await page.context().newPage();
    await sibling.goto(origin);
    await sibling.getByLabel("言語", { exact: true }).selectOption("en");
    await checkLocale("en");
    await sibling.close();
    assert.equal(await page.getByLabel("Follow-up instructions", { exact: true }).inputValue(), pending);
    await switchTo("ja");
    assert.equal(await page.getByLabel("追加指示", { exact: true }).inputValue(), pending);
    await switchTo("en");
    await page.reload();
    await checkLocale("en");
    await visible("Fix the addition bug");
    await button("New task").waitFor();
    await button("Hide sidebar").click();
    await page.keyboard.press("Control+k");
    const search = page.getByRole("textbox", { name: "Search tasks" });
    await search.fill("no matching title");
    await visible("No matching tasks");
    await button("Clear search").click();
    await button("Expand workspace").click();
    await button("Restore split view").click();
    await button("Switch to light mode").click();
    await page.reload();
    await button("Switch to dark mode").click();
    const englishReview = await previewEnglish();
    await switchTo("ja");
    await page.reload();
    await checkLocale("ja");
    await visible("加算関数の不具合を修正");
    await visible("CI 成功");
    await fits();
    await button("差分をコピー").click();
    const patch = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(patch, /\+  return a \+ b;/);
    const [file] = await Promise.all([page.waitForEvent("download"), page.locator("a[download]").click()]);
    assert.equal(await readFile(await file.path(), "utf8"), patch);
    await button(/チェック/).click();
    await visible("修正前のテスト");
    await visible("修正後のテスト");
    await button("Draft PR を確認").click();
    await modal.locator("summary").click();
    const [base, head, job] = await modal.locator("dd").allTextContents();
    assert.deepEqual(englishReview, [base, head, job]);
    assert.match(base, /^[0-9a-f]{40}$/);
    assert.match(head, /^[0-9a-f]{40}$/);
    assert.notEqual(base, head);
    assert.match(job, /^[0-9a-f-]{36}$/);
    await button("ローカルで承認").click();
    await visible("承認済み");
    console.log("Verified locale persistence, pending input, bilingual approval details, diff, download and CI history");

    await page.getByLabel("追加指示").fill("再修正の上限を確認");
    await page.getByLabel("ハーネス").selectOption("kiro-crew");
    await button("再修正あり").click();
    await button("再実行").click();
    await visible("再修正を適用");
    await visible("CI 成功");
    await button(/実行履歴/).click();
    assert.equal(await page.locator(".rows .row").count(), 2);
    await button(/実行 #1/).click();
    await button("承認内容を表示").click();
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });
    await page.locator(".tasks button").first().click();
    await visible("再修正を適用");
    console.log("Verified bounded retry, switching Runs and previous approval");

    await button("新しいタスク").click();
    await modal.getByLabel("依頼内容").fill("キャンセルの動作を確認");
    await modal.getByLabel("ハーネス").selectOption("kiro-cli");
    await button("タスクを開始").click();
    await button("停止").click();
    await visible("停止済み");
    await page.setViewportSize({ width: 375, height: 800 });
    await fits();
    await button("タスク一覧").click();
    await page.locator(".tasks button").last().click();
    await visible("再修正を適用");
    await switchTo("en");
    await visible("再修正の上限を確認");
    await fits();
    const mobileReview = await previewEnglish();
    await switchTo("ja");
    await button("Draft PR を確認").click();
    await modal.locator("summary").click();
    assert.deepEqual(await modal.locator("dd").allTextContents(), mobileReview);
    await fits();
    assert.ok(await modal.evaluate(el => el.scrollWidth <= el.clientWidth));
    await button("ローカルで承認").click();
    await visible("承認済み");
    await page.reload();
    await checkLocale("ja");
    await visible("停止済み");
    await button("タスク一覧").click();
    await page.locator(".tasks button").last().click();
    await visible("承認済み");
    const privatePage = await browser.newPage({ locale: "en-US" });
    await privatePage.addInitScript(() => {
      Object.defineProperty(window, "localStorage", { get() { throw Error("Storage disabled"); } });
    });
    await privatePage.goto(origin);
    await privatePage.getByLabel("Language", { exact: true }).selectOption("ja");
    await privatePage.locator("html[lang=ja]").waitFor();
    await privatePage.close();
    assert.deepEqual(errors, []);
    console.log("Verified cancellation, mobile navigation and approval after reload");
  } finally {
    await browser.close();
  }
});
