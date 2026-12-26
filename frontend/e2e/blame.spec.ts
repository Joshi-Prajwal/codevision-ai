import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn, openRepoInWorkspace, horizontalOverflow } from "./fixtures";

// Blame and line history (mock mode, sample commits): the gutter toggle, the hover card on a line number, the cursor line's
// blame in the bar (the keyboard's view), and the line history dialog whose commits open their diffs.

async function openFile(page: Page) {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("tab", { name: /^Findings/ }).click();
  await page.locator("[data-finding] > button").first().click();
  await expect(page.locator(".monaco-editor .view-lines").first()).toBeVisible();
}

test("the blame gutter shows commits and authors, with who, when and the message on hover", async ({ page }) => {
  await openFile(page);
  const toggle = page.getByRole("button", { name: "Blame", exact: true });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  const gutter = page.locator(".monaco-editor .line-numbers").filter({ hasText: /^[0-9a-f]{7} \w+/ }).first();
  await expect(gutter).toBeVisible();
  await gutter.hover();
  const card = page.getByRole("dialog", { name: /^Commit [0-9a-f]{7}$/ });
  await expect(card).toBeVisible();
  await expect(card.locator("time")).toHaveAttribute("datetime", /T/);
  await expect(card.getByRole("link", { name: /open the commit on GitHub/ })).toHaveAttribute("href", /\/commit\//);
  // The bar names the cursor line's commit too.
  await expect(page.getByText(/was last changed in/)).toBeAttached();
  await toggle.click();
  await expect(page.locator(".monaco-editor .line-numbers").filter({ hasText: /^[0-9a-f]{7} / })).toHaveCount(0);
});

test("the commit card stays open under the pointer when the editor redraws the line the pointer came from", async ({ page }) => {
  await openFile(page);
  await page.getByRole("button", { name: "Blame", exact: true }).click();
  await page.locator(".monaco-editor .line-numbers").filter({ hasText: /^[0-9a-f]{7} \w+/ }).first().hover();
  const card = page.getByRole("dialog", { name: /^Commit [0-9a-f]{7}$/ });
  await expect(card).toBeVisible();
  const b = (await card.boundingBox())!;
  const text = (await page.locator(".view-line span span").first().boundingBox())!;
  await page.mouse.move(text.x + 10, text.y + text.height / 2); // off the line number, over the code: the card is about to hide
  // Redrawn as Monaco does it, so no pointerout comes from the old spans (see finding-card.spec.ts).
  await page.evaluate(() => document.querySelectorAll(".view-line").forEach((line) => line.replaceChildren(...[...line.childNodes].map((n) => n.cloneNode(true)))));
  await page.mouse.move(b.x + 60, b.y + 20);
  await page.waitForTimeout(700); // longer than the hide delay
  await expect(card).toBeVisible();
});

test("line history lists the commits that changed the lines, each opening its diff, by keyboard", async ({ page }) => {
  await openFile(page);
  const history = page.getByRole("button", { name: /^Line history/ });
  await history.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: /^History of line/ });
  await expect(dialog).toContainText("newest first");
  const first = dialog.getByRole("button", { name: /Show its diff/ }).first();
  await first.focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByLabel(/^Diff of /)).toBeVisible();
  await expect(dialog.getByRole("link", { name: /on GitHub/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(history).toBeFocused();
});

for (const theme of ["dark", "light"] as const) {
  test(`blame and line history pass axe and fit 390 px (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
    await openFile(page);
    await page.getByRole("button", { name: "Blame", exact: true }).click();
    await expect(page.getByText(/was last changed in/)).toBeAttached();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
      await page.waitForTimeout(300);
      await page.getByRole("button", { name: /^Line history/ }).click();
      const dialog = page.getByRole("dialog", { name: /^History of line/ });
      await dialog.getByRole("button", { name: /Show its diff/ }).first().click();
      await expect(dialog.getByLabel(/^Diff of /)).toBeVisible();
      await page.mouse.move(1, 1);
      await page.waitForTimeout(200);
      for (const scope of ["dialog[open]"]) {
        const { violations } = await new AxeBuilder({ page }).include(scope).analyze();
        const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
        expect(bad, bad.join("\n")).toEqual([]);
      }
      await page.keyboard.press("Escape");
      const bar = page.getByRole("button", { name: "Blame", exact: true }).locator("xpath=../..");
      const { violations } = await new AxeBuilder({ page }).include("main").exclude(".monaco-editor").analyze();
      const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
      expect(bad, bad.join("\n")).toEqual([]);
      await expect(bar).toBeVisible();
      expect(await horizontalOverflow(page)).toBe(0);
    }
  });
}
