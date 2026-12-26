import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn, openRepoInWorkspace, MOD } from "./fixtures";

// The editor's lightbulb (Ctrl+.) on a finding's line, and its context menu (Shift+F10): ask, explain, fix, permalinks,
// github.dev, GitHub, and VS Code (with an honest note until the clone's folder is set).

test("Ctrl+. on a finding's line opens its actions, by keyboard; Ignore with reason keeps the note", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await expect(page.getByText(/^Ln \d+/).first()).toBeVisible({ timeout: 45_000 });
  await page.locator(".monaco-editor textarea").first().focus();
  await page.keyboard.press(`${MOD}+Period`);
  const menu = page.getByRole("menu", { name: /^Actions for: JWT signature not verified/ });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem")).toHaveText(["Explain", "Suggest fix", "Add to the one-shot fix", /^(Create issue|Open issue #\d+)$/, "Ignore with reason…"]);
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(menu.getByRole("menuitem", { name: "Ignore with reason…" })).toBeFocused();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Ignore this finding?" });
  await dialog.getByRole("radio", { name: "False positive" }).check();
  await dialog.getByRole("textbox", { name: /^Why/ }).fill("Test-only token decoder, never deployed");
  await dialog.getByRole("button", { name: "Ignore" }).click();
  await expect(page.getByText("Marked as a false positive")).toBeVisible();
  await expect(page.getByRole("button", { name: /^JWT signature not verified/ })).toHaveCount(0);
});

test("Add to the one-shot fix puts the finding in the assistant's Fix these; Escape closes the menu back to the editor", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await expect(page.getByText(/^Ln \d+/).first()).toBeVisible({ timeout: 45_000 });
  await page.locator(".monaco-editor textarea").first().focus();
  await page.keyboard.press(`${MOD}+Period`);
  const menu = page.getByRole("menu");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest(".monaco-editor"))).toBe(true);
  await page.keyboard.press(`${MOD}+Period`);
  await menu.getByRole("menuitem", { name: "Add to the one-shot fix" }).click();
  await expect(page.getByText("Added to the one-shot fix (1)")).toBeVisible();
  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("group", { name: "Chat or assistant" }).getByRole("button", { name: /Assistant/ }).click();
  await expect(page.getByRole("group", { name: "One-shot fix" })).toContainText("1 finding picked");
});

test("Ctrl+. where there is no finding says so", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await expect(page.getByText(/^Ln \d+/).first()).toBeVisible({ timeout: 45_000 });
  await page.locator(".monaco-editor textarea").first().focus();
  // Line 1 of tokens.py has no finding.
  await page.evaluate(() => (window as unknown as { monaco: { editor: { getEditors(): { setPosition(p: { lineNumber: number; column: number }): void }[] } } }).monaco.editor.getEditors()[0].setPosition({ lineNumber: 1, column: 1 }));
  await expect(page.getByText(/^Ln 1, Col 1/).first()).toBeVisible();
  await page.keyboard.press(`${MOD}+Period`);
  await expect(page.getByText("No finding on this line")).toBeVisible();
});

/** Choose an item of the editor's context menu (Shift+F10). Under load a click can land while Monaco's menu is still settling
 * and do nothing: it is retried until the menu has closed, which is when Monaco has run the item. */
async function pick(page: Page, name: string) {
  const menu = page.locator(".monaco-menu");
  await expect(async () => {
    if (await menu.count()) await page.keyboard.press("Escape");
    await page.locator(".monaco-editor textarea").first().focus();
    await page.keyboard.press("Shift+F10");
    const item = page.locator(".monaco-menu .action-label", { hasText: name });
    await expect(item).toBeVisible({ timeout: 3000 });
    await item.hover();
    await item.click();
    await expect(menu).toHaveCount(0, { timeout: 2000 });
  }).toPass({ timeout: 30_000 });
}

test("the context menu: ask prefills the chat, Open in VS Code explains the clone path, Open on GitHub uses the scanned commit", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await context.route(/^https:\/\/(github\.com|github\.dev)\//, (r) => r.fulfill({ status: 200, body: "ok" }));
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await expect(page.getByText(/^Ln \d+/).first()).toBeVisible({ timeout: 45_000 });
  const textarea = page.locator(".monaco-editor textarea").first();
  const menuItem = (name: string) => page.locator(".monaco-menu .action-label", { hasText: name });

  await textarea.focus();
  await page.keyboard.press("Shift+F10");
  for (const label of ["Ask CodeVision about this", "Explain selection", "Fix selection (approval still required)", "Copy permalink", "Open in VS Code", "Open in github.dev", "Open on GitHub"])
    await expect(menuItem(label)).toBeVisible();
  await page.keyboard.press("Escape");
  await pick(page, "Copy permalink");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toMatch(/^https:\/\/github\.com\/[^/]+\/invoice-service\/blob\/[0-9a-f]{7}\/app\/auth\/tokens\.py#L\d+/);

  await pick(page, "Open in VS Code");
  await expect(page.getByText("Where is this repository on your computer?")).toBeVisible();

  await page.keyboard.press("Escape"); // the dialog the VS Code link opened
  const popup = context.waitForEvent("page", { timeout: 30_000 });
  await pick(page, "Open on GitHub");
  expect((await popup).url()).toMatch(/^https:\/\/github\.com\/[^/]+\/invoice-service\/blob\/[0-9a-f]{7}\/app\/auth\/tokens\.py#L\d+/);

  await pick(page, "Ask CodeVision about this");
  await expect(page.getByRole("textbox", { name: "Message CodeVision" })).toHaveValue(/^About line \d+ of app\/auth\/tokens\.py: $/);
  await expect(page.getByRole("textbox", { name: "Message CodeVision" })).toBeFocused();
});

test("Explain selection asks the chat, Fix selection only prefills the assistant, and Open in github.dev uses the scanned commit", async ({ page, context }) => {
  await context.route(/^https:\/\/(github\.com|github\.dev)\//, (r) => r.fulfill({ status: 200, body: "ok" }));
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await expect(page.getByText(/^Ln \d+/).first()).toBeVisible({ timeout: 45_000 });
  await page.locator(".monaco-editor textarea").first().focus();
  await page.keyboard.press("Shift+F10");
  // Monaco hosts the menu outside the editor, so it needs its own colours: without them it was transparent with black text.
  const colours = await page.locator(".monaco-menu").first().evaluate((el) => {
    const c = getComputedStyle(el);
    return ["--vscode-menu-background", "--vscode-menu-foreground"].map((v) => c.getPropertyValue(v).trim());
  });
  expect(colours.every(Boolean), "the context menu has a background and a text colour").toBe(true);
  await page.keyboard.press("Escape");
  await pick(page, "Explain selection");
  await expect(page.getByText(/^Explain line \d+ of tokens\.py/).first()).toBeVisible();

  // Fix selection prefills the assistant's message and sends nothing: the developer reads it, sends it, and still approves the result.
  await pick(page, "Fix selection");
  const box = page.getByRole("textbox", { name: "Message the assistant" });
  await expect(box).toHaveValue(/^Propose a fix for lines? [\d–]+ of app\/auth\/tokens\.py\.$/);
  await expect(page.getByText(/^Proposed change/)).toHaveCount(0);

  const popup = context.waitForEvent("page", { timeout: 30_000 });
  await pick(page, "Open in github.dev");
  expect((await popup).url()).toMatch(/^https:\/\/github\.dev\/[^/]+\/invoice-service\/blob\/[0-9a-f]{7}\/app\/auth\/tokens\.py#L\d+/);
});

for (const theme of ["dark", "light"] as const) {
  test(`the lightbulb menu and the ignore dialog pass axe (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
    await gotoSignedIn(page, "/workspace");
    await openRepoInWorkspace(page, /invoice-service/);
    await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
    await expect(page.getByText(/^Ln \d+/).first()).toBeVisible({ timeout: 45_000 });
    await page.locator(".monaco-editor textarea").first().focus();
    await page.keyboard.press(`${MOD}+Period`);
    const menu = await new AxeBuilder({ page }).include('[role="menu"]').analyze();
    expect(menu.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
    await page.getByRole("menuitem", { name: "Ignore with reason…" }).click();
    const dialog = await new AxeBuilder({ page }).include("dialog[open]").analyze();
    expect(dialog.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
  });
}

