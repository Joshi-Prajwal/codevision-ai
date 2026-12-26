import AxeBuilder from "@axe-core/playwright";
import { test, expect, gotoSignedIn, horizontalOverflow, openRepoInWorkspace, MOD } from "./fixtures";
import type { Page } from "@playwright/test";

// Split editor: Ctrl+\ adds a group (three at most), Alt+1/2/3 focus one (the browser keeps Ctrl+1..9), tabs move
// between groups by dragging or a command, a group with no files closes, the layout comes back per repository, and
// Compare with... diffs the open file against another file or itself at a commit.

async function workspace(page: Page) {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await expect(page.getByRole("tab", { name: "tokens.py", selected: true })).toBeVisible();
  await expect(page.getByText(/^Ln \d+/).first()).toBeVisible({ timeout: 45_000 });
  await page.locator("main").first().click({ position: { x: 5, y: 5 } });
}
const groups = (page: Page) => page.locator("section[data-group]");
/** Open a file in the focused group with Go to file. */
async function goToFile(page: Page, name: string) {
  await page.keyboard.press(`${MOD}+p`);
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await palette.getByRole("combobox").fill(name);
  // The repository's files load when the palette opens: Enter before they are listed has nothing to open.
  await expect(palette.getByRole("option", { name: new RegExp(`^${name.replace(".", "\\.")}\\b`), selected: true })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name, selected: true }).first()).toBeVisible();
}

test("split, focus, move and close groups by keyboard; the layout comes back after a reload", async ({ page }) => {
  await workspace(page);
  await page.keyboard.press(`${MOD}+Backslash`);
  await expect(groups(page)).toHaveCount(2);
  await expect(page.getByRole("region", { name: "Editor group 2 (focused)" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Editor group 2 (focused)" }).locator(".monaco-editor")).toBeVisible();
  await page.keyboard.press(`${MOD}+Backslash`);
  await page.keyboard.press(`${MOD}+Backslash`); // a fourth is refused: three at most
  await expect(groups(page)).toHaveCount(3);

  await page.keyboard.press("Alt+1");
  await expect(page.getByRole("region", { name: "Editor group 1 (focused)" })).toBeVisible();
  await page.keyboard.press("Alt+3");
  await expect(page.getByRole("region", { name: "Editor group 3 (focused)" })).toBeVisible();

  // Closing a group's only file closes the group.
  await page.locator("main").first().click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Alt+w");
  await expect(groups(page)).toHaveCount(2);

  // Open another file in group 1, then move it to group 2 with the command.
  await page.keyboard.press("Alt+1");
  await goToFile(page, "models.py");
  const moved = "models.py";
  await expect(page.getByRole("region", { name: "Editor group 1 (focused)" }).getByRole("tab", { name: moved })).toBeVisible();
  await page.locator("main").first().click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Alt+Shift+BracketRight");
  await expect(page.getByRole("region", { name: "Editor group 2 (focused)" }).getByRole("tab", { name: moved })).toBeVisible();

  await page.reload();
  await expect(groups(page)).toHaveCount(2, { timeout: 30_000 });
  await expect(page.getByRole("region", { name: /^Editor group 2/ }).getByRole("tab", { name: moved })).toBeVisible();
});

test("a tab can be dragged to another group", async ({ page }) => {
  await workspace(page);
  await goToFile(page, "models.py");
  await page.getByRole("button", { name: "Split editor" }).first().click();
  await expect(groups(page)).toHaveCount(2);
  const first = page.getByRole("region", { name: /^Editor group 1/ });
  const tab = first.getByRole("tab", { name: "tokens.py" });
  await tab.locator("..").dragTo(page.getByRole("tablist", { name: "Open files, group 2" }));
  await expect(page.getByRole("region", { name: /^Editor group 2/ }).getByRole("tab", { name: "tokens.py" })).toBeVisible();
  await expect(first.getByRole("tab", { name: "tokens.py" })).toHaveCount(0);
});

test("Compare with another file, and with the file at a commit", async ({ page }) => {
  await workspace(page);
  await page.keyboard.press(`${MOD}+k`);
  await page.getByRole("dialog", { name: "Command palette" }).getByRole("combobox").fill("Compare with");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: /^Compare tokens\.py with/ });
  await dialog.getByLabel("File").selectOption({ index: 1 });
  await dialog.getByRole("button", { name: "Compare" }).click();
  await expect(dialog.getByText(/^Left: /)).toBeVisible();
  await expect(dialog.locator(".monaco-diff-editor")).toBeVisible();

  await dialog.getByRole("radio", { name: "This file at a commit" }).click();
  await dialog.getByLabel("Commit SHA or branch").fill("deadbee");
  await dialog.getByRole("button", { name: "Compare" }).click();
  await expect(dialog.getByRole("alert")).toContainText("The sample repository has only its scanned commit");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

for (const theme of ["dark", "light"] as const) {
  test(`split groups and Compare pass axe and fit 390 px (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
    await workspace(page);
    await page.keyboard.press(`${MOD}+Backslash`);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
      await page.waitForTimeout(300);
      const { violations } = await new AxeBuilder({ page }).include("section[data-group]").exclude(".monaco-editor").analyze();
      const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
      expect(bad, bad.join("\n")).toEqual([]);
      expect(await horizontalOverflow(page)).toBe(0);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.keyboard.press(`${MOD}+k`);
    await page.getByRole("dialog", { name: "Command palette" }).getByRole("combobox").fill("Compare with");
    await page.keyboard.press("Enter");
    const { violations } = await new AxeBuilder({ page }).include("dialog[open]").analyze();
    expect(violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
  });
}
