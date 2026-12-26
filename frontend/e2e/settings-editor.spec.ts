import AxeBuilder from "@axe-core/playwright";
import { test, expect, focusEditor, gotoSignedIn, horizontalOverflow, openRepoInWorkspace, MOD } from "./fixtures";
import type { Page } from "@playwright/test";

// Settings → All settings: the registry's settings, searchable, by category, with a Modified filter, resets and the
// settings JSON (validated against the schema generated from the registry).

const row = (page: Page, key: string) => page.locator(`[data-setting="${key}"]`);
const stored = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("cv-settings") ?? "{}").state ?? {});

test("search, Modified filter, the key on focus and a reset, by keyboard only", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=all", {}, { freshLayout: true }); // an account with every setting at its default, so the one change is the only modified one
  const search = page.getByRole("searchbox", { name: "Search settings" });
  await search.focus();
  await page.keyboard.type("word wrap");
  await expect(page.getByText("1 setting", { exact: true })).toBeVisible();
  const select = row(page, "editor.wordWrap").getByRole("combobox");
  await select.focus();
  await expect(row(page, "editor.wordWrap").getByText("editor.wordWrap", { exact: true })).toHaveCSS("opacity", "1"); // the key, on focus
  await select.selectOption("on");
  await expect(row(page, "editor.wordWrap").getByText("Modified")).toBeVisible();
  expect((await stored(page))["editor.wordWrap"]).toBe("on");

  await search.fill("");
  await page.getByRole("button", { name: /^Modified \(1\)$/ }).click();
  await expect(page.locator("[data-setting]")).toHaveCount(1);
  const reset = row(page, "editor.wordWrap").getByRole("button", { name: "Reset Word wrap to its default" });
  await reset.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("No modified settings here: everything is at its default.")).toBeVisible();
  expect((await stored(page))["editor.wordWrap"]).toBe("off");
});

test("Reset all in a category asks first, then resets only that category", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=all");
  await row(page, "editor.tabSize").getByRole("textbox").fill("2");
  await row(page, "editor.tabSize").getByRole("textbox").press("Enter");
  await row(page, "editor.minimap.enabled").getByRole("switch").click();
  await row(page, "workbench.breadcrumbs.enabled").getByRole("switch").click();
  await page.getByRole("group", { name: "Categories" }).getByRole("button", { name: "Editor", exact: true }).click();
  await page.getByRole("button", { name: "Reset all in Editor" }).click();
  const dialog = page.getByRole("dialog", { name: "Reset all Editor settings?" });
  await expect(dialog).toContainText("Minimap, Tab size");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect((await stored(page))["editor.tabSize"]).toBe(2); // nothing changed without the confirmation
  await page.getByRole("button", { name: "Reset all in Editor" }).click();
  await dialog.getByRole("button", { name: "Reset", exact: true }).click();
  const s = await stored(page);
  expect([s["editor.tabSize"], s["editor.minimap.enabled"], s["workbench.breadcrumbs.enabled"]]).toEqual([4, true, false]);
});

test("a number outside its range is refused with the reason, and Escape restores the saved value", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=all");
  const box = row(page, "editor.tabSize").getByRole("textbox");
  await box.fill("40");
  await box.press("Enter");
  await expect(row(page, "editor.tabSize").getByText("Tab size must be a whole number from 1 to 8.")).toBeVisible();
  await expect(box).toHaveAttribute("aria-invalid", "true");
  expect((await stored(page))["editor.tabSize"]).toBe(4);
  await box.press("Escape");
  await expect(box).toHaveValue("4");
});

test("settings JSON: invalid JSON and unknown keys are refused with reasons; a valid save applies and a removed line resets", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=all");
  await row(page, "editor.fontSize").getByRole("textbox").fill("15");
  await row(page, "editor.fontSize").getByRole("textbox").press("Enter");
  await page.getByRole("button", { name: "Open settings (JSON)" }).click();
  await expect(page).toHaveURL(/section=all&json=1/);
  const editor = page.getByRole("textbox", { name: /^Settings JSON/ });
  await expect(editor).toBeAttached();
  const set = (text: string) => page.evaluate((t) => (window as unknown as { monaco: { editor: { getModels(): { uri: { toString(): string }; setValue(v: string): void }[] } } }).monaco.editor.getModels().find((m) => m.uri.toString().includes("codevision-settings"))!.setValue(t), text);
  await expect.poll(() => page.evaluate(() => (window as unknown as { monaco?: { editor: { getModels(): { getValue(): string }[] } } }).monaco?.editor.getModels().map((m) => m.getValue()).join(""))).toContain('"editor.fontSize": 15');

  await set('{ "editor.fontSize": 15, ');
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Not saved" })).toContainText("This isn't valid JSON");

  await set('{\n  "editor.fontSize": 40,\n  "made.up": true,\n  "workbench.tourDone": false\n}\n');
  await expect(page.getByText(/^3 problems in the editor/)).toBeVisible(); // the schema's inline errors
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const alert = page.getByRole("alert").filter({ hasText: "Not saved" });
  await expect(alert).toContainText("editor.fontSize must be a whole number from 11 to 18.");
  await expect(alert).toContainText("made.up isn't a setting.");
  await expect(alert).toContainText("workbench.tourDone is kept by CodeVision and isn't edited here.");
  expect((await stored(page))["editor.fontSize"]).toBe(15); // nothing was half-saved

  await set('{\n  "editor.lineNumbers": "relative"\n}\n');
  await focusEditor(page);
  await page.keyboard.press(`${MOD}+s`);
  await expect.poll(async () => (await stored(page))["editor.lineNumbers"]).toBe("relative");
  expect((await stored(page))["editor.fontSize"]).toBe(13); // removed from the JSON: back to its default
  await page.getByRole("button", { name: /Back to settings/ }).click();
  await expect(row(page, "editor.lineNumbers").getByText("Modified")).toBeVisible();
});

test("editor settings apply to the open file at once; breadcrumbs follow their setting", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=all");
  await row(page, "editor.wordWrap").getByRole("combobox").selectOption("on");
  await row(page, "editor.lineNumbers").getByRole("combobox").selectOption("relative");
  await row(page, "editor.minimap.enabled").getByRole("switch").click();
  await row(page, "workbench.breadcrumbs.enabled").getByRole("switch").click();
  await page.goto("/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await expect(page.locator(".monaco-editor .view-lines").first()).toBeVisible();
  const options = await page.evaluate(() => {
    const m = (window as unknown as { monaco: { editor: { getEditors(): { getRawOptions(): Record<string, unknown> }[] } } }).monaco;
    const o = m.editor.getEditors()[0].getRawOptions();
    return { wordWrap: o.wordWrap, lineNumbers: o.lineNumbers, minimap: (o.minimap as { enabled: boolean }).enabled };
  });
  expect(options).toEqual({ wordWrap: "on", lineNumbers: "relative", minimap: false });
  await expect(page.getByRole("navigation", { name: "File path" })).toHaveCount(0);
});

test("a cached setting under its old flat name still applies (migrated in this browser)", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("cv-settings", JSON.stringify({ version: 0, state: { editorFontSize: 16, minSeverity: "high", tourDone: true } })));
  await gotoSignedIn(page, "/settings?section=all");
  await expect(row(page, "editor.fontSize").getByRole("textbox")).toHaveValue("16");
  await expect(row(page, "analysis.severityToShow").getByRole("combobox")).toHaveValue("high");
});

for (const theme of ["dark", "light"] as const) {
  test(`the settings editor and JSON pass axe and fit 390 px (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
    await gotoSignedIn(page, "/settings?section=all");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
      await page.goto("/settings?section=all");
      await row(page, "editor.tabSize").getByRole("textbox").fill("99"); // an error message on screen too
      await page.waitForTimeout(250);
      const { violations } = await new AxeBuilder({ page }).include("main").analyze();
      const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
      expect(bad, bad.join("\n")).toEqual([]);
      expect(await horizontalOverflow(page)).toBe(0);

      await page.goto("/settings?section=all&json=1");
      await expect(page.getByRole("textbox", { name: /^Settings JSON/ })).toBeAttached();
      await page.waitForTimeout(250);
      const json = await new AxeBuilder({ page }).include("main").exclude(".monaco-editor").analyze();
      const badJson = json.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
      expect(badJson, badJson.join("\n")).toEqual([]);
      expect(await horizontalOverflow(page)).toBe(0);
    }
  });
}
