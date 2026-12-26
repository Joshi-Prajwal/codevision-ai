import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn, openRepoInWorkspace, horizontalOverflow } from "./fixtures";

// The pull requests panel (mock mode, labelled samples): open and recently closed pull requests with checks by name, review
// state, conflicts and local times; a pull request's files and diffs; CodeVision's own fix marked with Undo; findings posted
// as one comment-only review after a preview. Read-only otherwise.

async function openPanel(page: Page) {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("navigation", { name: "Activity" }).getByRole("button", { name: "Pull Requests" }).click();
  const panel = page.getByRole("region", { name: "Pull requests" });
  await expect(panel.getByText("Sample")).toBeVisible();
  return panel;
}

test("lists open and closed pull requests with checks, reviews and conflicts, and opens one's files", async ({ page }) => {
  const panel = await openPanel(page);
  await expect(panel.getByRole("tab", { name: /Open/ })).toHaveAttribute("aria-selected", "true");
  const mine = panel.getByRole("button", { name: /parameterise the invoice search query/ });
  await expect(mine).toContainText("CodeVision fix");
  const csv = panel.getByRole("button", { name: /Add CSV export/ });
  await expect(csv).toContainText("1 of 3 checks failed");
  await expect(csv).toContainText("Changes requested");
  await expect(csv).toContainText("Has conflicts");
  await expect(csv).toContainText("feature/csv-export → main");
  await expect(panel).toContainText("Read-only");

  await csv.click();
  await expect(panel.getByRole("heading", { name: /Add CSV export/ })).toBeVisible();
  for (const [name, word] of [["lint", "failed"], ["tests", "running"], ["build", "passed"]]) {
    await expect(panel.getByRole("listitem").filter({ hasText: name }).filter({ hasText: word }).first()).toBeVisible();
  }
  await expect(panel.locator("time").first()).toHaveAttribute("datetime", /T/);
  await expect(panel.getByRole("button", { name: /Undo/ })).toHaveCount(0); // not CodeVision's
  const file = panel.getByRole("button", { name: /Show the diff/ }).first();
  await file.click();
  await expect(panel.getByLabel(/^Diff of /).first()).toBeVisible();

  await panel.getByRole("button", { name: "All pull requests" }).click();
  await panel.getByRole("tab", { name: /Recently closed/ }).click();
  await expect(panel.getByRole("button", { name: /stop logging the database password/ })).toContainText("CodeVision fix");
});

test("CodeVision's own pull request offers Undo, which asks first", async ({ page }) => {
  const panel = await openPanel(page);
  await panel.getByRole("button", { name: /parameterise the invoice search query/ }).click();
  await panel.getByRole("button", { name: "Undo" }).click();
  const ask = page.getByRole("dialog", { name: "Undo pull request #7?" });
  await expect(ask).toContainText("is not touched");
  await expect(ask.getByRole("button", { name: "Cancel" })).toBeFocused();
  await ask.getByRole("button", { name: "Close it and delete its branch" }).click();
  await expect(panel.getByRole("status")).toContainText("Sample: pull request #7 is closed");
});

test("findings go on a pull request as one comment-only review after a preview, by keyboard", async ({ page }) => {
  const panel = await openPanel(page);
  await panel.getByRole("button", { name: /Add CSV export/ }).click();
  const comment = panel.getByRole("button", { name: "Comment findings" });
  await comment.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Comment findings on pull request #6" });
  const boxes = dialog.getByRole("checkbox");
  const count = await boxes.count();
  for (let i = 0; i < count; i++) {
    await boxes.nth(i).focus();
    await page.keyboard.press("Space");
  }
  await dialog.getByRole("button", { name: "Preview comments" }).click();
  await expect(dialog).toContainText("as one review whose only action is Comment");
  await expect(dialog).toContainText("Skipped (not on a changed line)");
  const post = dialog.getByRole("button", { name: /^Post \d+ comments? as one review$/ });
  await expect(post).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("status")).toContainText(/Sample: Posted \d+ comments? as one review that only comments/);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

for (const theme of ["dark", "light"] as const) {
  test(`the pull requests panel passes axe and fits 390 px (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
    await gotoSignedIn(page, "/workspace");
    await openRepoInWorkspace(page, /invoice-service/);
    const panel = page.getByRole("region", { name: "Pull requests" });
    const rail = page.getByRole("navigation", { name: "Activity" });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
      await page.waitForTimeout(300);
      if (!(await panel.isVisible())) await rail.getByRole("button", { name: "Pull Requests" }).click();
      await panel.getByRole("button", { name: /Add CSV export/ }).click();
      await panel.getByRole("button", { name: /Show the diff/ }).first().click();
      await page.waitForTimeout(300);
      for (const scope of ['[aria-label="Pull requests"]']) {
        const { violations } = await new AxeBuilder({ page }).include(scope).analyze();
        const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
        expect(bad, bad.join("\n")).toEqual([]);
      }
      expect(await horizontalOverflow(page)).toBe(0);
      await panel.getByRole("button", { name: "Comment findings" }).click();
      const dialog = page.getByRole("dialog", { name: /Comment findings/ });
      await dialog.getByRole("checkbox").first().check();
      await dialog.getByRole("button", { name: "Preview comments" }).click();
      await expect(dialog.getByText(/only action is/)).toBeVisible();
      await page.mouse.move(1, 1); // the resting state, not the button under the pointer
      await page.waitForTimeout(200);
      const { violations } = await new AxeBuilder({ page }).include("dialog[open]").analyze();
      const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
      expect(bad, bad.join("\n")).toEqual([]);
      await page.keyboard.press("Escape");
      await panel.getByRole("button", { name: "All pull requests" }).click();
      await rail.getByRole("button", { name: "Pull Requests" }).click();
      await expect(panel).toBeHidden();
    }
  });
}
