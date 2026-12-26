import { test, expect, seedSession } from "./fixtures";

// The server renders in its own timezone/locale; the browser may differ. Dates, times,
// ids, theme and storage reads must not cause hydration mismatches (the fixture fails the
// test on any hydration warning or console error).

const PATHS = ["/login", "/home", "/repo/repo_docs", "/workspace", "/workspace/fix/f_bill_sqli", "/security", "/security/repo_docs", "/reports/repo_docs", "/reports/repo_docs?view=stored", "/history", "/history?repo=repo_docs", "/settings", "/nope/404"];

for (const [label, opts] of [
  ["UTC+14, de-DE", { timezoneId: "Pacific/Kiritimati", locale: "de-DE" }],
  ["UTC-10, ar-EG", { timezoneId: "Pacific/Honolulu", locale: "ar-EG" }],
] as const) {
  test.describe(label, () => {
    test.use(opts);
    test("every page hydrates cleanly, with saved light theme and reduced motion", async ({ page }) => {
      test.setTimeout(180_000);
      await seedSession(page);
      await page.evaluate(() => {
        localStorage.setItem("cv-theme", "light");
        localStorage.setItem("cv-reduce-motion", "1");
        localStorage.setItem("cv-settings", JSON.stringify({ state: { editorFontSize: 15, reduceMotion: true, tourDone: true }, version: 0 }));
      });
      for (const path of PATHS) {
        await page.goto(path);
        await expect(page.locator("main").first()).toBeVisible();
        await page.waitForTimeout(1500);
        await expect(page.locator("html"), path).toHaveAttribute("data-theme", "light");
      }
    });
  });
}
