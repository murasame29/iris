import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { withDemo } from "./server.ts";

// Binding our own server before navigating prevents this test from mutating an existing demo.
await withDemo(async origin => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 1360, height: 860 }, locale: "ja-JP", permissions: ["clipboard-read", "clipboard-write"],
    });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.name));
    page.on("response", response => { if (response.status() >= 400) errors.push(String(response.status())); });
    await page.route("**/*", route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      errors.push("unexpected outbound request");
      return route.abort();
    });
    const button = (name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });
    const visible = (text: string) => page.getByText(text).first().waitFor({ state: "visible" });
    const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const modal = page.locator("dialog");

    await page.goto(origin);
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
    assert.match(base, /^[0-9a-f]{40}$/);
    assert.match(head, /^[0-9a-f]{40}$/);
    assert.notEqual(base, head);
    assert.match(job, /^[0-9a-f-]{36}$/);
    await button("ローカルで承認").click();
    await visible("承認済み");
    console.log("Verified diff, download, CI history and local approval");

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
    await button("Draft PR を確認").click();
    await modal.locator("summary").click();
    await fits();
    assert.ok(await modal.evaluate(el => el.scrollWidth <= el.clientWidth));
    await button("ローカルで承認").click();
    await visible("承認済み");
    await page.reload();
    await visible("停止済み");
    await button("タスク一覧").click();
    await page.locator(".tasks button").last().click();
    await visible("承認済み");
    assert.deepEqual(errors, []);
    console.log("Verified cancellation, mobile navigation and approval after reload");
  } finally {
    await browser.close();
  }
});
