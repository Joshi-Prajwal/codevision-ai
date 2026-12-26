import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn, openRepoInWorkspace, horizontalOverflow } from "./fixtures";

// Issues from findings (mock mode, a labelled sample): a preview of exactly what would be opened (permalink at the scanned
// commit, severity, tier, how to fix), then the issue's link on the finding, which never opens a second one.

async function openFinding(page: Page) {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("tab", { name: /^Findings/ }).click();
  const item = page.locator("[data-finding]").first();
  await item.locator("> button").click();
  return item;
}

test("a finding's issue is previewed, opened by keyboard, then linked on the finding", async ({ page }) => {
  const item = await openFinding(page);
  const open = item.getByRole("button", { name: "Open an issue" });
  await open.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Open a GitHub issue for this finding?" });
  await expect(dialog).toContainText("[CodeVision]");
  await expect(dialog).toContainText(/\/blob\/a3f9c21\/.+#L\d+/);
  await expect(dialog).toContainText(/Evidence: (Deterministic|AI suggestion|Validated)/);
  await expect(dialog).toContainText("Severity:");
  const confirm = dialog.getByRole("button", { name: "Open issue on GitHub" });
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("status")).toContainText(/Sample: Opened issue #\d+\. Nothing was written to GitHub/);
  await page.keyboard.press("Enter"); // Done
  await expect(dialog).toBeHidden();
  const link = item.getByRole("link", { name: /^Issue #\d+/ });
  await expect(link).toHaveAttribute("href", /\/issues\/\d+$/);
  await expect(item.getByRole("button", { name: "Open an issue" })).toHaveCount(0);
});

for (const theme of ["dark", "light"] as const) {
  test(`the issue preview passes axe and fits 390 px (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
    await openFinding(page);
    for (const width of [1440, 390]) {
      // On a phone the findings move into a drawer (a new host for the finding's actions): open the finding there again.
      await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
      await page.waitForTimeout(300);
      const open = page.getByRole("button", { name: "Open an issue" }).first();
      if (!(await open.isVisible())) {
        // The AI panel is a drawer at this width, closed after the resize; the finding stays open in it.
        await page.getByRole("navigation", { name: "Activity" }).getByRole("button", { name: "Findings" }).click();
        await page.waitForTimeout(300);
        if (!(await open.isVisible())) await page.locator("[data-finding] > button").first().click();
      }
      await open.click();
      const dialog = page.getByRole("dialog", { name: "Open a GitHub issue for this finding?" });
      await expect(dialog).toContainText("[CodeVision]");
      await page.mouse.move(1, 1);
      await page.waitForTimeout(300);
      const { violations } = await new AxeBuilder({ page }).include("dialog[open]").analyze();
      const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
      expect(bad, bad.join("\n")).toEqual([]);
      expect(await horizontalOverflow(page)).toBe(0);
      await expect(dialog.getByRole("button", { name: "Open issue on GitHub" })).toBeInViewport();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    }
  });
}
