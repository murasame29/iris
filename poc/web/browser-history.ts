import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { chromium } from "playwright";
import type { ReviewRun } from "./types.ts";
import { withDemo } from "./server.ts";

// Start with a fresh database tunnel, browser and web session. Never submit a model request here.
export async function verifyHistory(context: string, expected?: ReviewRun, resident = false) {
  if (context !== "admin@flowers") throw Error("Expected --context admin@flowers");
  const signal = AbortSignal.timeout(150_000);
  let verified = false;
  await withDemo(async url => {
    const browser = await chromium.launch();
    let stage = "session";
    try {
      const page = await browser.newPage({ locale: "ja-JP", viewport: { width: 1440, height: 900 } });
      const origin = new URL(url).origin;
      let unexpected = false;
      await page.route("**/*", route => {
        const request = route.request();
        const { origin: target, pathname } = new URL(request.url());
        if (target === origin && (request.method() === "GET"
            || (pathname === "/api/session" && request.method() === "POST"))) return route.continue();
        unexpected = true;
        return route.abort();
      });
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + "/api/runs" && r.request().method() === "GET"),
        page.goto(url),
      ]);
      assert.equal(response.status(), 200);
      const runs = await response.json() as ReviewRun[];
      const run = runs[0];
      assert.ok(run && runs.length <= 20 && runs.every(r => r.archived && r.readOnly && r.persistent && r.state === "succeeded"));
      assert.equal(run.runtime, "flowers");
      assert.ok(run.headSha && run.patch && run.checks.length === 2 && run.checks[1].sha === run.headSha);
      if (expected) {
        assert.equal(run.id, expected.id);
        assert.equal(run.approved, expected.approved);
        assert.ok(run.patch === expected.patch && run.instruction === expected.instruction);
        assert.deepEqual(run.checks, expected.checks);
      }
      stage = "history";
      await page.locator(".past-run").getByText(/保存済み/).waitFor();
      await page.locator(".range code").filter({ hasText: run.headSha.slice(0, 7) }).waitFor();
      assert.equal(await page.getByLabel("追加指示", { exact: true }).count(), 0);
      assert.ok(await page.getByRole("button", { name: "新しいタスク", exact: true }).isEnabled());
      if (process.env.IRIS_CAPTURE_LIVE === "1") {
        const dir = await mkdtemp("/tmp/iris-history-");
        await page.evaluate(() => document.fonts.ready.then(() => true));
        await page.screenshot({ path: dir + "/history-ja.png", animations: "disabled" });
        console.log("History screenshot", dir);
      }
      stage = "locale";
      await page.getByLabel("言語", { exact: true }).selectOption("en");
      await page.locator(".past-run").getByText(/read-only/).waitFor();
      stage = "approval";
      await page.getByRole("button", { name: run.approved ? "View approval" : "Review changes", exact: true }).click();
      await page.locator("dialog summary").click();
      assert.deepEqual(await page.locator("dialog dd").allTextContents(),
        [run.baseSha, ...(run.continuedFrom ? [run.continuedFrom] : []), run.headSha, run.checks[1].runId]);
      assert.equal(await page.locator("dialog button.primary:enabled").count(), 0);
      assert.equal(unexpected, false);
      verified = true;
      console.log(JSON.stringify({ archived: run.id, approved: run.approved, readOnly: run.readOnly, restored: runs.length }));
    } catch {
      console.error("History test stopped at " + stage);
      throw Error("Cannot confirm saved history");
    } finally { await browser.close(); }
  }, { resident, context, names: ["murasame29/iris"], kiro: false, signal, persistent: true });
  signal.throwIfAborted();
  assert.ok(verified);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const resident = args[0] === "--resident";
  if (resident) args.shift();
  if (args.length !== 2 || args[0] !== "--context") throw Error("Expected --context admin@flowers");
  await verifyHistory(args[1], undefined, resident);
}
