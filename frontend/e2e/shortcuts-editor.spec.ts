import AxeBuilder from "@axe-core/playwright";
import { test, expect, gotoSignedIn, horizontalOverflow, openRepoInWorkspace, MOD } from "./fixtures";
import type { Page } from "@playwright/test";

// Settings → Keyboard shortcuts: every command with its shortcut and where it works; rebind by pressing keys (clashes
// and browser-reserved keys shown before saving), remove, reset, reset all; the palette and the shortcuts list follow.

const row = (page: Page, id: string) => page.locator(`[data-command="${id}"]`);
const bindings = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("cv-settings") ?? "{}").state?.["keyboard.bindings"] ?? []);

test("every command is listed with its keys and where it works, and search finds by command or keys", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=keyboard");
  await expect(row(page, "toggle-sidebar")).toContainText("Toggle sidebar");
  await expect(row(page, "toggle-sidebar")).toContainText("Anywhere, even while typing");
  await expect(row(page, "export-pdf")).toContainText("No shortcut");
  await page.getByRole("searchbox", { name: "Search shortcuts" }).fill("ctrl + shift + f");
  await expect(page.locator("[data-command]")).toHaveCount(1);
  await expect(row(page, "search-files")).toBeVisible();
  await expect(page.getByText("Keys the browser keeps")).toBeVisible();
});

test("rebind by pressing keys, by keyboard only: a clash is shown before saving and the new keys work at once", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=keyboard");
  const change = row(page, "toggle-ai").getByRole("button", { name: "Change the shortcut for Toggle AI panel" });
  await change.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Change the shortcut for Toggle AI panel" });
  await expect(dialog.getByRole("textbox", { name: "New shortcut for Toggle AI panel" })).toBeFocused();
  await page.keyboard.press(`${MOD}+j`);
  await expect(dialog).toContainText("is already used by Toggle bottom panel");
  await expect(dialog.getByRole("button", { name: "Save anyway" })).toBeEnabled();
  await page.keyboard.press(`${MOD}+t`); // the browser keeps it: refused with the reason
  await expect(dialog).toContainText("The browser keeps Mod+T (it opens a new browser tab)");
  await expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
  await page.keyboard.press("Alt+Shift+KeyA");
  await expect(dialog.getByRole("textbox")).toHaveAccessibleName("New shortcut for Toggle AI panel");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect.poll(() => bindings(page)).toEqual([{ command: "toggle-ai", keys: "Alt+Shift+A" }]);
  await expect(row(page, "toggle-ai")).toContainText("Changed");

  // The palette shows the new keys; the old ones no longer toggle the panel, the new ones do.
  await page.goto("/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.locator("main").first().click({ position: { x: 5, y: 5 } }); // focus out of fields
  await page.keyboard.press(`${MOD}+k`);
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await palette.getByRole("combobox").fill("Toggle AI panel");
  await expect(palette.getByLabel("Shortcut: Alt + Shift + A")).toBeVisible();
  await page.keyboard.press("Escape");
  const inert = () => page.getByRole("tab", { name: /^Chat/ }).evaluate((el) => !!el.closest("[inert]"));
  expect(await inert()).toBe(false);
  await page.keyboard.press("Alt+b");
  await page.waitForTimeout(300);
  expect(await inert()).toBe(false);
  await page.keyboard.press("Alt+Shift+KeyA");
  await expect.poll(inert).toBe(true);
});

test("remove, reset one, and reset all (which asks first)", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=keyboard");
  await row(page, "go-history").getByRole("button", { name: "Remove the shortcut for Open History" }).click();
  await expect(row(page, "go-history")).toContainText("No shortcut");
  await row(page, "toggle-bottom").getByRole("button", { name: "Change the shortcut for Toggle bottom panel" }).click();
  await page.keyboard.press("Alt+Shift+KeyJ");
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect.poll(async () => (await bindings(page)).length).toBe(2);

  await row(page, "go-history").getByRole("button", { name: "Reset the shortcut for Open History" }).click();
  await expect.poll(async () => (await bindings(page)).length).toBe(1);
  await page.getByRole("button", { name: "Reset all" }).click();
  const confirm = page.getByRole("dialog", { name: "Reset all keyboard shortcuts?" });
  await confirm.getByRole("button", { name: "Cancel" }).click();
  expect((await bindings(page)).length).toBe(1);
  await page.getByRole("button", { name: "Reset all" }).click();
  await confirm.getByRole("button", { name: "Reset all" }).click();
  await expect.poll(() => bindings(page)).toEqual([]);
  await expect(page.getByRole("button", { name: "Changed (0)" })).toBeVisible();
});

test("the shortcuts list (Ctrl+/) shows the user's bindings and links to the editor", async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem("cv-settings", JSON.stringify({ version: 0, state: { "workbench.tourDone": true, "keyboard.bindings": [{ command: "go-file", keys: "Alt+Shift+P" }] } })),
  );
  await gotoSignedIn(page, "/workspace");
  // The shortcut works once the app is ready: a key pressed while the page is still starting has nothing to reach.
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
  await page.locator("main").first().click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD}+/`);
  const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(dialog.getByRole("listitem").filter({ hasText: "Go to file" }).getByLabel(/^Alt \+ Shift \+ P$/)).toBeVisible();
  await dialog.getByRole("link", { name: "Change shortcuts" }).click();
  await expect(page).toHaveURL(/section=keyboard/);
});

for (const theme of ["dark", "light"] as const) {
  test(`the shortcuts editor and its dialog pass axe and fit 390 px (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
    await gotoSignedIn(page, "/settings?section=keyboard");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
      await page.waitForTimeout(250);
      const { violations } = await new AxeBuilder({ page }).include("main").analyze();
      const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
      expect(bad, bad.join("\n")).toEqual([]);
      expect(await horizontalOverflow(page)).toBe(0);
      await row(page, "toggle-ai").getByRole("button", { name: /^Change the shortcut/ }).click();
      await page.keyboard.press(`${MOD}+j`);
      const dialog = await new AxeBuilder({ page }).include("dialog[open]").analyze();
      const badDialog = dialog.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
      expect(badDialog, badDialog.join("\n")).toEqual([]);
      await page.keyboard.press("Escape");
    }
  });
}
