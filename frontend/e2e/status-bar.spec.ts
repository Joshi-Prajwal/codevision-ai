import AxeBuilder from "@axe-core/playwright";
import { test, expect, gotoSignedIn, horizontalOverflow, openRepoInWorkspace } from "./fixtures";
import type { Page } from "@playwright/test";

// The status bar and the untrusted-repository notice. Mock mode: the sample repository is behind its branch, the assistant can
// answer (?ai=resting and ?ai=unavailable try the other states), and the engine answers.

async function workspace(page: Page, query = "") {
  await gotoSignedIn(page, `/workspace${query}`, {}, { noticeUnread: true });
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await expect(page.getByText(/^Ln \d+/).first()).toBeVisible({ timeout: 45_000 });
}
const BAR = "footer:has(nav[aria-label='Legal'])";
const bar = (page: Page) => page.locator(BAR);

test("the status bar shows branch, commit, freshness, problems, engine, AI and the cursor, each with a tooltip or an action", async ({ page }) => {
  await workspace(page);
  const footer = bar(page);
  await expect(footer.getByTitle(/^Branch shown: /)).toBeVisible();
  await expect(footer.getByTitle(/^Scanned commit /)).toBeVisible();
  await expect(footer.getByRole("button", { name: /commits? ahead of this scan/ })).toBeVisible();
  await expect(footer.getByRole("button", { name: /open problems?\. Click to open Problems/ })).toBeVisible();
  await expect(footer.getByRole("button", { name: /^CodeVision Engine: ready/ })).toBeVisible();
  await expect(footer.getByRole("button", { name: /Cloud: the analysis engine/ })).toContainText("AI ready");
  await expect(footer.getByTitle("Cursor line and column")).toContainText(/^Ln \d+, Col \d+$/);
  await expect(footer.getByTitle("Language of this file")).toBeVisible();
  // The UI never names a model, a provider or a worker.
  await expect(footer).not.toContainText(/openai|anthropic|claude|gpt|gemini|llama|ollama|reviewer|attacker|auditor/i);
});

test("Problems opens the Problems panel; the AI item opens the assistant; the engine item opens Usage", async ({ page }) => {
  await workspace(page);
  const footer = bar(page);
  await page.getByRole("tab", { name: /^Terminal/ }).click();
  await footer.getByRole("button", { name: /Click to open Problems/ }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: /^Problems/, selected: true })).toBeVisible();

  await footer.getByRole("button", { name: /Click to open the assistant/ }).click();
  await expect(page.getByRole("tab", { name: /^Chat/, selected: true })).toBeVisible();

  await footer.getByRole("button", { name: /^CodeVision Engine/ }).click();
  await expect(page).toHaveURL(/\/settings\?section=usage/);
});

test("a repository that is behind says how far and updates to the latest on click", async ({ page }) => {
  await workspace(page);
  await expect(bar(page).getByText("Scanning")).toBeHidden({ timeout: 60_000 }); // the sample scan that runs on open
  await bar(page).getByRole("button", { name: /commits? ahead of this scan/ }).click();
  // The sample queue then runs the update like any scan: the bar says so in place of "behind" (the freshness bar has its own spec).
  await expect(bar(page).getByTitle(/^Updating to the latest commit/)).toContainText(/^Updating \d+%$/);
  await expect(bar(page).getByRole("button", { name: /commits? ahead of this scan/ })).toBeHidden();
});

test("AI availability: resting says until when in local time, unavailable says so", async ({ page }) => {
  await workspace(page, "?ai=resting");
  await expect(bar(page).getByText(/^AI unavailable until \d\d:\d\d$/)).toBeVisible();
  await page.goto("/workspace?ai=unavailable");
  await openRepoInWorkspace(page, /invoice-service/);
  await expect(bar(page).getByText("AI unavailable", { exact: true })).toBeVisible();
});

test("the untrusted notice shows once per repository, is dismissible, and the Sandbox item reopens it", async ({ page }) => {
  await workspace(page);
  const banner = page.getByRole("region", { name: "Untrusted repository" });
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("treated as data, never as instructions");
  await banner.getByRole("button", { name: "Got it" }).click();
  await expect(banner).toBeHidden();

  await page.reload();
  await openRepoInWorkspace(page, /invoice-service/);
  await expect(page.getByText(/^Ln \d+|JWT signature/).first()).toBeVisible();
  await expect(banner).toBeHidden();

  // Reachable later from the status bar, by keyboard only.
  await bar(page).getByRole("button", { name: /Click to read how untrusted code is handled/ }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "This repository's code is untrusted" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("never followed as instructions");
  await expect(dialog).toContainText("isolated sandboxes");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

for (const theme of ["dark", "light"] as const) {
  test(`the status bar and the notice pass axe and fit 390 px, keeping the items that matter (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
    await workspace(page);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
      await page.waitForTimeout(300);
      const { violations } = await new AxeBuilder({ page }).include(BAR).include("section[aria-label='Untrusted repository']").analyze();
      const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
      expect(bad, bad.join("\n")).toEqual([]);
      expect(await horizontalOverflow(page)).toBe(0);
    }
    // At 390 px the low-priority items are gone and the ones that matter are still there and inside the screen.
    const footer = bar(page);
    await expect(footer.getByRole("button", { name: /Click to open Problems/ })).toBeVisible();
    await expect(footer.getByRole("button", { name: /Click to open the assistant/ })).toBeVisible();
    await expect(footer.getByTitle("Cursor line and column")).toBeVisible();
    await expect(footer.getByRole("button", { name: /^CodeVision Engine/ })).toBeHidden();
    await expect(footer.getByTitle("Language of this file")).toBeHidden();
    const box = await footer.boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
    const clipped = await footer.evaluate((el) => el.scrollWidth > el.clientWidth);
    expect(clipped, "a status bar item is cut off at 390 px").toBe(false);
  });
}
