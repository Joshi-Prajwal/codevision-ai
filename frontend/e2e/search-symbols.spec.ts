import AxeBuilder from "@axe-core/playwright";
import { test, expect, gotoSignedIn, horizontalOverflow, openRepoInWorkspace, MOD } from "./fixtures";
import type { Page } from "@playwright/test";

// Search across the repository (Ctrl+Shift+F), the Outline of the open file, and Go to symbol in the file (Ctrl+Shift+O)
// and in the repository (Ctrl+Alt+T: the browser keeps Ctrl+T).

async function workspace(page: Page) {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await expect(page.getByRole("tab", { name: "tokens.py", selected: true })).toBeVisible();
  await expect(page.getByText(/^Ln \d+/).first()).toBeVisible({ timeout: 45_000 });
  await page.locator("main").first().click({ position: { x: 5, y: 5 } });
}
const status = (page: Page) => page.locator("#search-status");

test("search by keyboard only: options, results grouped by file with counts, open at the line", async ({ page }) => {
  await workspace(page);
  await page.keyboard.press(`${MOD}+Shift+f`);
  const input = page.getByRole("textbox", { name: "Search the repository" });
  await expect(input).toBeFocused();
  await page.keyboard.type("def ");
  await expect(status(page)).toContainText(/\d+ results? in \d+ files?/);
  await expect(status(page)).toContainText("(sample)");
  const files = page.getByRole("tree", { name: "Search results" }).locator('[aria-level="1"]');
  const first = files.first();
  await expect(first).toHaveAttribute("aria-label", /, \d+ match(es)?$/);

  // Arrow keys move through the tree, Left closes a file, Right opens it again, Enter opens a match at its line.
  await page.keyboard.press("ArrowDown");
  await expect(first).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(first).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("ArrowRight");
  await expect(first).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("ArrowDown");
  const match = page.getByRole("tree", { name: "Search results" }).locator('[aria-level="2"]').first();
  await expect(match).toBeFocused();
  const line = Number((await match.getAttribute("aria-label"))!.match(/^Line (\d+)/)![1]);
  await page.keyboard.press("Enter");
  await expect(page.getByText(new RegExp(`^Ln ${line},`)).first()).toBeVisible();

  // Match case and whole word narrow it; an invalid regular expression says why.
  await input.fill("DEF");
  await page.getByRole("button", { name: "Match case" }).click();
  await expect(status(page)).toContainText("No results");
  await page.getByRole("button", { name: "Match case" }).click();
  await page.getByRole("button", { name: "Use regular expression" }).click();
  await input.fill("(unclosed");
  await expect(page.getByRole("alert").filter({ hasText: "That isn't a valid regular expression" })).toBeVisible();
  await input.fill("(a+)+$");
  await expect(page.getByRole("alert").filter({ hasText: "nested repeats" })).toBeVisible();
});

test("include and exclude globs; Collapse all", async ({ page }) => {
  await workspace(page);
  await page.keyboard.press(`${MOD}+Shift+f`);
  await page.getByRole("textbox", { name: "Search the repository" }).fill("import");
  await expect(status(page)).toContainText(/results? in/);
  const all = await page.getByRole("tree", { name: "Search results" }).locator('[aria-level="1"]').count();
  await page.getByRole("button", { name: "Files to include and exclude" }).click();
  await page.getByRole("textbox", { name: "Files to include" }).fill("*.py");
  await expect.poll(async () => (await page.getByRole("tree", { name: "Search results" }).locator('[aria-level="1"]').allTextContents()).every((t) => t.includes(".py"))).toBe(true);
  await page.getByRole("textbox", { name: "Files to include" }).fill("");
  await page.getByRole("textbox", { name: "Files to exclude" }).fill("*.py");
  await expect.poll(async () => (await page.getByRole("tree", { name: "Search results" }).locator('[aria-level="1"]').allTextContents()).some((t) => t.includes(".py"))).toBe(false);
  expect(all).toBeGreaterThan(0);
  await page.getByRole("textbox", { name: "Files to exclude" }).fill("");
  await expect(page.getByRole("tree", { name: "Search results" }).locator('[aria-level="1"]')).toHaveCount(all);
  await page.getByRole("button", { name: "Collapse all" }).click();
  await expect(page.getByRole("tree", { name: "Search results" }).locator('[aria-level="2"]')).toHaveCount(0);
});

test("the Outline lists the open file's symbols and jumps to one; Ctrl+Shift+O and Ctrl+Alt+T find symbols", async ({ page }) => {
  await workspace(page);
  const outline = page.getByRole("list", { name: /^Symbols in / });
  await expect(outline).toBeVisible();
  const firstSymbol = outline.getByRole("button").first();
  const label = (await firstSymbol.getAttribute("aria-label"))!;
  const line = Number(label.match(/line (\d+)$/)![1]);
  await firstSymbol.click();
  await expect(page.getByText(new RegExp(`^Ln ${line},`)).first()).toBeVisible();

  await page.locator("main").first().click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD}+Shift+o`);
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette.getByRole("button", { name: /Symbols in file/ })).toBeVisible();
  await expect(palette.getByRole("option").first()).toBeVisible();
  await page.keyboard.press("Escape");

  await page.keyboard.press(`${MOD}+Alt+t`);
  await expect(palette.getByRole("button", { name: /Symbols in repository/ })).toBeVisible();
  const name = label.split(",")[0];
  await palette.getByRole("combobox").fill(name);
  await expect(palette.getByRole("option").first()).toContainText(name);
  await page.keyboard.press("Enter");
  await expect(palette).toBeHidden();
});

test("Go to finding moved to Ctrl+Shift+K (Ctrl+Shift+O is symbols)", async ({ page }) => {
  await workspace(page);
  await page.keyboard.press(`${MOD}+Shift+k`);
  await expect(page.getByRole("dialog", { name: "Command palette" }).getByRole("button", { name: /^Findings/ })).toBeVisible();
});

for (const theme of ["dark", "light"] as const) {
  test(`search and the outline pass axe and fit 390 px (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
    await workspace(page);
    await page.keyboard.press(`${MOD}+Shift+f`);
    await page.getByRole("textbox", { name: "Search the repository" }).fill("def");
    await expect(status(page)).toContainText(/results? in/);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
      await page.waitForTimeout(300);
      if (width < 500) {
        await page.keyboard.press(`${MOD}+Shift+f`);
        await expect(page.getByRole("complementary", { name: "Search" })).toBeVisible();
      }
      const { violations } = await new AxeBuilder({ page }).include('aside[aria-label="Search"]').analyze();
      const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
      expect(bad, bad.join("\n")).toEqual([]);
      expect(await horizontalOverflow(page)).toBe(0);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("button", { name: "Repositories" }).click();
    const outline = await new AxeBuilder({ page }).include('section[aria-labelledby="outline-title"]').analyze();
    const badOutline = outline.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id);
    expect(badOutline).toEqual([]);
  });
}
