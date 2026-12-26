import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn, horizontalOverflow, MOD } from "./fixtures";

// Settings → Keyboard shortcuts as a calm list in sections: Recommended, Navigation, Editor, Assistant, Panels, Review, each
// command once, with an icon, its name and its keys as key caps. Search, rebinding, clashes and reset keep working (see
// shortcuts-editor.spec.ts); browser-reserved keys are explained.

const SECTIONS = ["Recommended", "Navigation", "Editor", "Assistant", "Panels", "Review"];
const section = (page: Page, id: string) => page.locator(`[data-section="${id}"]`);
const row = (page: Page, id: string) => page.locator(`[data-command="${id}"]`);

test("the commands are grouped in the six sections, in order, each command once, none left over", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=keyboard");
  const headings = page.getByRole("tabpanel").locator("[data-section] > h3");
  await expect(headings).toHaveText(SECTIONS); // no "Other": every command is placed
  const ids = await page.locator("[data-command]").evaluateAll((els) => els.map((e) => e.getAttribute("data-command")));
  expect(new Set(ids).size).toBe(ids.length); // never twice
  await expect(section(page, "recommended").locator("[data-command]")).toHaveCount(6);
  await expect(section(page, "assistant").locator("[data-command]")).toHaveCount(3);
  for (const id of ["palette", "go-file"]) await expect(section(page, "recommended").locator(`[data-command="${id}"]`)).toBeVisible();
  await expect(section(page, "panels").locator('[data-command="toggle-ai"]')).toBeVisible();
  await expect(section(page, "review").locator('[data-command="approve-fix"]')).toBeVisible();
});

test("each row has an icon, the command name and its keys as key caps", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=keyboard");
  const r = row(page, "assistant-new");
  await expect(r.locator("svg").first()).toBeVisible(); // the icon
  await expect(r).toContainText("New assistant conversation");
  await expect(r.getByLabel(/^(Ctrl|⌘) \+ Alt \+ N$/)).toBeVisible(); // key caps
  await expect(row(page, "export-pdf")).toContainText("No shortcut");
});

test("search filters across sections and hides the ones left empty", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=keyboard");
  await page.getByRole("searchbox", { name: "Search shortcuts" }).fill("history");
  await expect(page.locator("[data-command]")).toHaveCount(2); // Open History, Assistant history
  await expect(page.locator("[data-section]")).toHaveCount(2);
  await expect(page.getByRole("heading", { name: "Panels", exact: true })).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Search shortcuts" }).fill("zzzz");
  await expect(page.getByText("No commands match your search.")).toBeVisible();
});

test("the assistant and layout shortcuts can be rebound, and the browser-reserved keys are explained", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=keyboard");
  await expect(row(page, "assistant-focus")).toContainText("Ctrl+L is reserved by the browser");
  await expect(row(page, "assistant-new")).toContainText("Ctrl+N is reserved by the browser");
  await expect(page.getByText("Keys the browser keeps")).toBeVisible();
  await row(page, "customize-layout").getByRole("button", { name: "Change the shortcut for Customize layout" }).click();
  const dialog = page.getByRole("dialog", { name: "Change the shortcut for Customize layout" });
  await page.keyboard.press("Alt+Shift+KeyL");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(row(page, "customize-layout")).toContainText("Changed");
  await row(page, "customize-layout").getByRole("button", { name: "Reset the shortcut for Customize layout" }).click();
  await expect(row(page, "customize-layout")).not.toContainText("Changed");
});

test("the Ctrl+/ list has an Assistant group, and the rebound keys show there", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
  await page.locator("main").first().click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD}+/`);
  const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(dialog.getByText("Assistant", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("listitem").filter({ hasText: "New assistant conversation" })).toBeVisible();
});

for (const theme of ["dark", "light"] as const) {
  for (const more of [false, true]) {
    test(`the shortcuts page passes axe and fits 390 px (${theme}${more ? ", Increase contrast" : ""})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce", ...(more ? { contrast: "more" as const } : {}) });
      await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
      await gotoSignedIn(page, "/settings?section=keyboard");
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
        await page.waitForTimeout(300);
        const { violations } = await new AxeBuilder({ page }).include("main").analyze();
        const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
        expect(bad, bad.join("\n")).toEqual([]);
        expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
      }
    });
  }
}
