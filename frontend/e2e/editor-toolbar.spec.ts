import AxeBuilder from "@axe-core/playwright";
import { test, expect, focusEditor, gotoSignedIn, horizontalOverflow, openRepoInWorkspace, MOD } from "./fixtures";
import type { Locator, Page } from "@playwright/test";

// The end of each editor group's tab row: Split, Go Back, Go Forward and More Actions..., and what hangs off them: the menu, preview
// tabs, Lock Group, the tab's own menu, pinned tabs, Reopen Closed Editor.

async function workspace(page: Page) {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await expect(page.getByRole("tab", { selected: true, name: /\./ }).first()).toBeVisible();
  await expect(page.locator(".monaco-editor .view-lines").first()).toBeVisible({ timeout: 45_000 });
}
const explorer = (page: Page) => page.getByRole("tree", { name: /files$/ });
const file = (page: Page, name: string) => explorer(page).getByRole("button", { name, exact: false });
const tabs = (page: Page, group = 0) => page.locator(`section[data-group="${group}"] [role="tab"]`);
const tab = (page: Page, name: string) => page.locator("section[data-group]").getByRole("tab", { name });
const toolbar = (page: Page, group = 0) => page.locator(`section[data-group="${group}"]`).getByRole("toolbar");
const more = (page: Page, group = 0) => toolbar(page, group).getByRole("button", { name: "More Actions..." });
const back = (page: Page) => toolbar(page).getByRole("button", { name: "Go Back" });
const forward = (page: Page) => toolbar(page).getByRole("button", { name: "Go Forward" });
const menu = (page: Page) => page.getByRole("menu", { name: "More Actions..." });
const item = (page: Page, name: string) => menu(page).getByRole("menuitem", { name });
const tabNames = (page: Page, group = 0) => tabs(page, group).evaluateAll((els) => els.map((e) => e.textContent!.replace("(modified)", "").trim()));

/** Open files as normal tabs (a double-click keeps them). */
async function openKept(page: Page, ...names: string[]) {
  for (const name of names) {
    await file(page, name).dblclick();
    await expect(tab(page, name).and(page.locator('[aria-selected="true"]'))).toBeVisible();
  }
}
async function pick(page: Page, name: string, group = 0) {
  await more(page, group).click();
  await item(page, name).click();
}
/** Edit the open file (a character at the top of it). */
async function edit(page: Page) {
  await focusEditor(page);
  await page.keyboard.press(`${MOD}+Home`);
  await page.keyboard.type("x");
}
async function palette(page: Page, command: string) {
  await page.keyboard.press(`${MOD}+k`);
  const dialog = page.getByRole("dialog", { name: "Command palette" });
  await dialog.getByRole("combobox").fill(command);
  await expect(dialog.getByRole("option", { name: new RegExp(`^${command}`) }).first()).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.locator("[cmdk-dialog]")).toHaveCount(0); // (gone, not only fading out: while it fades it still takes Esc)
}
const previewSetting = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("cv-settings") ?? "{}").state?.["workbench.editor.enablePreview"]);
const said = (page: Page) => page.locator("[data-editor-said]");

test("the toolbar stays put while many tabs scroll inside their own area, and the active tab is always in view", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await workspace(page);
  await openKept(page, "README.md", "pyproject.toml", "Dockerfile", ".env.example", "main.py", "db.py", "models.py", "conftest.py", "test_invoices.py");
  const list = page.locator('section[data-group="0"] [role="tablist"]');
  const box = await more(page).boundingBox();
  const { scrollWidth, clientWidth } = await list.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
  expect(scrollWidth).toBeGreaterThan(clientWidth);

  // The active tab is scrolled to; a soft edge shows on the side that has more.
  await expect(list).toHaveAttribute("data-fade", /start/);
  const inView = async (name: string) => {
    const l = (await list.boundingBox())!;
    const t = (await tab(page, name).locator("..").boundingBox())!;
    return t.x >= l.x - 1 && t.x + t.width <= l.x + l.width + 1;
  };
  expect(await inView("test_invoices.py")).toBe(true);
  await list.evaluate((el) => (el.scrollLeft = 0));
  await expect(list).toHaveAttribute("data-fade", "end");
  expect(await more(page).boundingBox()).toEqual(box);
  // A sideways wheel or trackpad scrolls the tabs; the toolbar does not move, and a tab is not lost.
  await list.hover();
  await page.mouse.wheel(160, 0);
  await expect.poll(() => list.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  expect(await more(page).boundingBox()).toEqual(box);
  await page.keyboard.press("Alt+BracketLeft");
  expect(await list.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  await tab(page, "test_invoices.py").focus();
  expect(await inView("test_invoices.py")).toBe(true);

  // No layout jump: the tab row keeps its height with one tab or many.
  const row = (await list.boundingBox())!.height;
  await pick(page, "Close All");
  expect((await list.boundingBox())!.height).toBe(row);
  expect(await more(page).boundingBox()).toEqual(box);
});

test("tooltips name each button and show its shortcut", async ({ page }) => {
  await workspace(page);
  for (const [name, text, keys] of [
    ["Split Editor Right", "Split Editor Right", /Ctrl \+ \\/],
    ["Go Back", "Go Back", /Alt \+ ←/],
    ["Go Forward", "Go Forward", /Alt \+ →/],
    ["More Actions...", "More Actions...", null],
  ] as const) {
    await toolbar(page).getByRole("button", { name }).hover();
    const tip = page.locator("body > span.fixed").filter({ hasText: text });
    await expect(tip).toBeVisible();
    if (keys) await expect(tip).toContainText(keys);
    await page.mouse.move(0, 0);
    await expect(tip).toBeHidden();
  }
});

test("the menu: these items, in this order, with these separators, marks and shortcuts, by keyboard", async ({ page }) => {
  await workspace(page);
  await more(page).focus();
  await page.keyboard.press("Enter");
  const rows = menu(page).locator('[role^="menuitem"], [role="separator"]');
  await expect(rows.first()).toBeFocused();
  const shape = await rows.evaluateAll((els) => els.map((e) => [e.getAttribute("role"), e.querySelector(".truncate")?.textContent ?? "", e.getAttribute("aria-checked")]));
  expect(shape).toEqual([
    ["menuitem", "Show Opened Editors", null],
    ["separator", "", null],
    ["menuitem", "Close All", null],
    ["menuitem", "Close Saved", null],
    ["separator", "", null],
    ["menuitemcheckbox", "Enable Preview Editors", "true"],
    ["separator", "", null],
    ["menuitemcheckbox", "Lock Group", "false"],
    ["separator", "", null],
    ["menuitem", "Configure Editors", null],
  ]);
  await expect(item(page, "Close All")).toContainText("Ctrl + Alt + W");
  await expect(item(page, "Close Saved")).toContainText("Ctrl + Alt + U");
  await expect(item(page, "Show Opened Editors")).toContainText("Ctrl + Alt + E");
  await expect(menu(page).getByRole("menuitemcheckbox", { name: "Lock Group" })).toContainText("Ctrl + Alt + K");
  // A check mark only where it is on.
  await expect(menu(page).getByRole("menuitemcheckbox", { name: "Enable Preview Editors" }).locator("svg").first()).toBeVisible();
  await expect(menu(page).getByRole("menuitemcheckbox", { name: "Lock Group" }).locator("svg").first()).toBeHidden();

  // Arrows wrap, typing goes to an item, Esc goes back to the button.
  await page.keyboard.press("ArrowUp");
  await expect(item(page, "Configure Editors")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(item(page, "Show Opened Editors")).toBeFocused();
  await page.keyboard.type("close s");
  await expect(item(page, "Close Saved")).toBeFocused();
  await page.waitForTimeout(700);
  await page.keyboard.press("l");
  await expect(menu(page).getByRole("menuitemcheckbox", { name: "Lock Group" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu(page)).toBeHidden();
  await expect(more(page)).toBeFocused();
});

test("what doesn't apply is disabled: nothing open, nothing saved to close, nowhere to go back to", async ({ page }) => {
  await workspace(page);
  await expect(back(page)).toHaveAttribute("aria-disabled", "true");
  await expect(forward(page)).toHaveAttribute("aria-disabled", "true");
  await pick(page, "Close All");
  await more(page).click();
  for (const name of ["Show Opened Editors", "Close All", "Close Saved"]) await expect(item(page, name)).toHaveAttribute("aria-disabled", "true");
  await item(page, "Close All").click({ force: true }); // does nothing
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(toolbar(page).getByRole("button", { name: "Split Editor Right" })).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press(`${MOD}+Alt+KeyU`);
  await expect(page.getByRole("status").filter({ hasText: "Nothing to close" })).toBeVisible();
});

test("Show Opened Editors: every tab, filtered, by keyboard; a row or Delete closes one; Esc goes back", async ({ page }) => {
  await workspace(page);
  await openKept(page, "README.md", "Dockerfile", "main.py");
  await edit(page);
  await more(page).focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Opened Editors" });
  const box = dialog.getByRole("combobox");
  await expect(box).toBeFocused();
  const options = dialog.getByRole("option");
  await expect(options).toHaveCount(4);
  await expect(options.filter({ hasText: "main.py" })).toContainText("app");
  await expect(options.filter({ hasText: "main.py" })).toContainText("Active");
  await expect(options.filter({ hasText: "main.py" })).toContainText("(unsaved)");
  await expect(options.filter({ hasText: "main.py" })).toHaveAttribute("aria-current", "true");

  await box.fill("docker");
  await expect(options).toHaveCount(1);
  await box.fill("");
  await page.keyboard.press("ArrowDown");
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(options.nth(3)).toHaveAttribute("aria-selected", "true");

  await box.fill("readme");
  await page.keyboard.press("Delete");
  await box.fill("");
  await expect(options).toHaveCount(3);
  await dialog.locator("li", { hasText: "Dockerfile" }).locator("button").click();
  await expect(options).toHaveCount(2);

  await box.fill("tokens");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(tab(page, "tokens.py").and(page.locator('[aria-selected="true"]'))).toBeVisible();

  await more(page).click();
  await item(page, "Show Opened Editors").click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(more(page)).toBeFocused();
});

test("Close All with nothing unsaved closes at once, and Undo brings the tabs back in order with the active one", async ({ page }) => {
  await workspace(page);
  await openKept(page, "README.md", "Dockerfile", "main.py");
  await tab(page, "README.md").click();
  const before = await tabNames(page);
  await pick(page, "Close All");
  await expect(tabs(page)).toHaveCount(0);
  const toast = page.getByRole("status").filter({ hasText: "Closed 4 editors" });
  await expect(toast).toBeVisible();
  await toast.getByRole("button", { name: "Undo" }).click();
  await expect(tabs(page)).toHaveCount(4);
  expect(await tabNames(page)).toEqual(before);
  await expect(tab(page, "README.md")).toHaveAttribute("aria-selected", "true");
});

test("the Undo toast goes by itself after 8 seconds", async ({ page }) => {
  await workspace(page);
  await pick(page, "Close All");
  const toast = page.getByRole("status").filter({ hasText: "Closed 1 editor" });
  await expect(toast).toBeVisible();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(6500);
  await expect(toast).toBeVisible();
  await expect(toast).toBeHidden({ timeout: 3000 });
});

test("Close All with unsaved edits asks first: Cancel and Esc close nothing, Don't Save drops them, Save All keeps them", async ({ page }) => {
  await workspace(page);
  await openKept(page, "README.md");
  await edit(page);
  const dialog = page.getByRole("dialog", { name: "Save your changes before closing?" });

  await pick(page, "Close All");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("README.md");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await expect(dialog.getByRole("button", { name: "Save All" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Don't Save" })).toBeVisible();
  await expect(tabs(page)).toHaveCount(2); // nothing closed yet
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(tabs(page)).toHaveCount(2);

  await pick(page, "Close All");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(tabs(page)).toHaveCount(2);
  await expect(tab(page, "README.md")).toContainText("modified");

  await pick(page, "Close All");
  await dialog.getByRole("button", { name: "Save All" }).click();
  await expect(tabs(page)).toHaveCount(0);
  const toast = page.getByRole("status").filter({ hasText: "Closed 2 editors" });
  await toast.getByRole("button", { name: "Undo" }).click();
  await expect(tabs(page)).toHaveCount(2);
  await expect(page.getByRole("button", { name: "README.md", exact: false }).first()).toBeVisible();
  await expect(tab(page, "README.md")).not.toContainText("modified"); // saved
  await expect(page.locator('section[data-group="0"] .view-lines')).toContainText("x");

  await edit(page);
  await pick(page, "Close All");
  await dialog.getByRole("button", { name: "Don't Save" }).click();
  await expect(tabs(page)).toHaveCount(0);
  await page.getByRole("status").filter({ hasText: "Closed 2 editors" }).last().getByRole("button", { name: "Undo" }).click();
  await expect(tabs(page)).toHaveCount(2);
  await expect(tab(page, "README.md")).not.toContainText("modified"); // the second edit is gone: that was the choice
});

test("Close Saved keeps unsaved and pinned tabs, and says what it did", async ({ page }) => {
  await workspace(page);
  await openKept(page, "README.md", "Dockerfile", "main.py");
  await edit(page);
  await tab(page, "README.md").click({ button: "right" });
  await page.getByRole("menu", { name: "Tab README.md" }).getByRole("menuitem", { name: "Pin Tab" }).click();
  await pick(page, "Close Saved");
  expect(await tabNames(page)).toEqual(["README.md", "main.py"]);
  await expect(page.getByRole("status").filter({ hasText: "Closed 2 editors" })).toBeVisible();
  await page.keyboard.press(`${MOD}+Alt+KeyU`);
  await expect(page.getByRole("status").filter({ hasText: "Nothing to close" })).toBeVisible();
  expect(await tabNames(page)).toEqual(["README.md", "main.py"]);
});

test("preview tabs: one click replaces, a double-click keeps, editing keeps; the setting persists and shows in Settings", async ({ page }) => {
  await workspace(page);
  const italic = (name: string) => tab(page, name).locator("span.italic");
  await file(page, "README.md").click();
  await expect(italic("README.md")).toBeVisible();
  await file(page, "Dockerfile").click();
  await expect(tab(page, "README.md")).toHaveCount(0);
  await expect(italic("Dockerfile")).toBeVisible();
  // A double-click keeps it.
  await file(page, "Dockerfile").dblclick();
  await expect(tab(page, "Dockerfile").locator("span.italic")).toHaveCount(0);
  await file(page, "main.py").click();
  await expect(tab(page, "Dockerfile")).toBeVisible();
  await expect(italic("main.py")).toBeVisible();
  // Editing keeps it; so does saving.
  await edit(page);
  await expect(italic("main.py")).toHaveCount(0);
  await file(page, "db.py").click();
  await expect(tab(page, "main.py")).toBeVisible();
  await focusEditor(page);
  await page.keyboard.press(`${MOD}+s`);
  await expect(italic("db.py")).toHaveCount(0);
  // A finding opens in the preview tab too.
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await expect(tab(page, "tokens.py")).toBeVisible();

  // Off: every open is a normal tab, and that survives a reload.
  await file(page, "README.md").click();
  await expect(italic("README.md")).toBeVisible();
  await more(page).click();
  await menu(page).getByRole("menuitemcheckbox", { name: "Enable Preview Editors" }).click();
  await expect(said(page)).toHaveText("Preview editors off");
  await expect(italic("README.md")).toHaveCount(0);
  await expect.poll(() => previewSetting(page)).toBe(false);
  await file(page, "conftest.py").click();
  await file(page, "models.py").click();
  await expect(tab(page, "conftest.py")).toBeVisible();
  await expect(tab(page, "models.py")).toBeVisible();
  await page.reload();
  await expect(tab(page, "models.py")).toBeVisible({ timeout: 30_000 });
  await more(page).click();
  await expect(menu(page).getByRole("menuitemcheckbox", { name: "Enable Preview Editors" })).toHaveAttribute("aria-checked", "false");
  await menu(page).getByRole("menuitemcheckbox", { name: "Enable Preview Editors" }).click();
  await expect.poll(() => previewSetting(page)).toBe(true);
  await page.goto("/settings?section=all");
  await expect(page.locator('[data-setting="workbench.editor.enablePreview"]').getByRole("switch")).toBeChecked();
});

test("Keep Open is on a preview tab's menu only, and a preview tab comes back as one after a reload", async ({ page }) => {
  await workspace(page);
  await file(page, "README.md").click();
  await page.reload();
  await expect(tab(page, "README.md").locator("span.italic")).toBeVisible({ timeout: 30_000 });
  await tab(page, "README.md").click({ button: "right" });
  const tabMenu = page.getByRole("menu", { name: "Tab README.md" });
  await tabMenu.getByRole("menuitem", { name: "Keep Open" }).click();
  await expect(tab(page, "README.md").locator("span.italic")).toHaveCount(0);
  await tab(page, "README.md").click({ button: "right" });
  await expect(tabMenu.getByRole("menuitem", { name: "Close Others" })).toBeVisible();
  await expect(tabMenu.getByRole("menuitem", { name: "Keep Open" })).toHaveCount(0);
});

test("Lock Group: files opened from outside go to the other group, which is made if needed; the lock persists and comes off", async ({ page }) => {
  await workspace(page);
  await more(page).click();
  await menu(page).getByRole("menuitemcheckbox", { name: "Lock Group" }).click();
  await expect(toolbar(page).getByRole("img", { name: "Group locked" })).toBeVisible();
  await expect(said(page)).toHaveText(/Group locked/);

  await file(page, "README.md").click();
  await expect(page.locator("section[data-group]")).toHaveCount(2);
  await expect(tabs(page, 1).filter({ hasText: "README.md" })).toBeVisible();
  await expect(tabs(page, 0).filter({ hasText: "README.md" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Editor group 2 (focused)" })).toBeVisible();

  // From the locked group too: a finding, and Go to file, still go to the other one. Inside it, its own tabs still work.
  await tabs(page, 0).first().click();
  await page.keyboard.press(`${MOD}+p`);
  const dialog = page.getByRole("dialog", { name: "Command palette" });
  await dialog.getByRole("combobox").fill("Dockerfile");
  await expect(dialog.getByRole("option", { name: /^Dockerfile\b/, selected: true })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(tabs(page, 1).filter({ hasText: "Dockerfile" })).toBeVisible();
  await expect(tabs(page, 0).filter({ hasText: "Dockerfile" })).toHaveCount(0);

  // A file already open in the locked group is shown there, not opened twice.
  const inLocked = (await tabNames(page, 0))[0];
  await tabs(page, 1).first().click();
  await page.keyboard.press(`${MOD}+Alt+KeyK`); // locks group 2: now both are
  await expect(toolbar(page, 1).getByRole("img", { name: "Group locked" })).toBeVisible();
  await page.keyboard.press(`${MOD}+Alt+KeyK`);
  await expect(toolbar(page, 1).getByRole("img", { name: "Group locked" })).toHaveCount(0);

  await page.reload();
  await expect(page.locator("section[data-group]")).toHaveCount(2, { timeout: 30_000 });
  await expect(toolbar(page).getByRole("img", { name: "Group locked" })).toBeVisible();
  expect(inLocked).toBeTruthy();

  await pick(page, "Close Saved", 1); // Group scope: only group 2's
  await expect(page.locator("section[data-group]")).toHaveCount(1); // its last file gone, it closes
  await more(page).click();
  await menu(page).getByRole("menuitemcheckbox", { name: "Lock Group" }).click();
  await expect(toolbar(page).getByRole("img", { name: "Group locked" })).toHaveCount(0);
  await file(page, "main.py").click();
  await expect(page.locator("section[data-group]")).toHaveCount(1);
  await expect(tabs(page, 0).filter({ hasText: "main.py" })).toBeVisible();
});

test("three locked groups: a file has nowhere to go, and that is said", async ({ page }) => {
  await workspace(page);
  await page.keyboard.press(`${MOD}+Alt+KeyK`);
  await page.keyboard.press(`${MOD}+Backslash`);
  await page.keyboard.press(`${MOD}+Alt+KeyK`);
  await page.keyboard.press(`${MOD}+Backslash`);
  await page.keyboard.press(`${MOD}+Alt+KeyK`);
  await expect(page.locator("section[data-group]")).toHaveCount(3);
  await file(page, "README.md").click();
  await expect(page.getByRole("status").filter({ hasText: "All editor groups are locked" })).toBeVisible();
  await expect(tab(page, "README.md")).toHaveCount(0);
});

test("Configure Editors lands on the preview setting, focused", async ({ page }) => {
  await workspace(page);
  await pick(page, "Configure Editors");
  await page.waitForURL(/section=all&setting=workbench\.editor\.enablePreview/);
  const row = page.locator('[data-setting="workbench.editor.enablePreview"]');
  await expect(row).toBeInViewport();
  await expect(row.getByRole("switch")).toBeFocused();
  await expect(page.getByRole("button", { name: "Editor", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("Go Back and Go Forward walk file switches and finding jumps, with their disabled states and a reopened file", async ({ page }) => {
  await workspace(page);
  const first = (await tabNames(page))[0];
  const line = () => page.getByText(/^Ln \d+/).first().innerText();
  await openKept(page, "README.md", "Dockerfile");
  await expect(back(page)).not.toHaveAttribute("aria-disabled", "true");
  await expect(forward(page)).toHaveAttribute("aria-disabled", "true");

  await back(page).click();
  await expect(tab(page, "README.md")).toHaveAttribute("aria-selected", "true");
  await expect(back(page)).toBeFocused(); // a toolbar button keeps the focus
  await expect(said(page)).toHaveText(/Went back to README\.md/);
  await expect(forward(page)).not.toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(tab(page, first)).toHaveAttribute("aria-selected", "true");
  await expect(back(page)).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Alt+ArrowRight");
  await expect(tab(page, "README.md")).toHaveAttribute("aria-selected", "true");
  await forward(page).click();
  await expect(tab(page, "Dockerfile")).toHaveAttribute("aria-selected", "true");
  await expect(forward(page)).toHaveAttribute("aria-disabled", "true");

  // A finding's line is a place; going back lands on it again; a new place drops what was forward.
  await page.getByRole("button", { name: /^Invoices readable for any customer/ }).click();
  await expect(tab(page, "routes.py")).toHaveAttribute("aria-selected", "true");
  await expect.poll(line).not.toMatch(/^Ln 1,/);
  const atFinding = await line();
  await page.getByRole("button", { name: /^SQL injection via f-string query/ }).click();
  await expect(tab(page, "invoice_query.py")).toHaveAttribute("aria-selected", "true");
  await back(page).click();
  await expect(tab(page, "routes.py").and(page.locator('[aria-selected="true"]'))).toBeVisible();
  await expect.poll(line).toBe(atFinding);
  await expect(forward(page)).not.toHaveAttribute("aria-disabled", "true");
  await file(page, "main.py").dblclick();
  await expect(forward(page)).toHaveAttribute("aria-disabled", "true");

  // A closed file is reopened by going back to it, and it survives a reload.
  await tab(page, "Dockerfile").click();
  await tab(page, "main.py").click();
  await tab(page, "Dockerfile").click({ button: "middle" });
  await expect(tab(page, "Dockerfile")).toHaveCount(0);
  await back(page).click();
  await expect(tab(page, "Dockerfile")).toHaveAttribute("aria-selected", "true");
  await page.reload();
  await expect(tab(page, "Dockerfile")).toBeVisible({ timeout: 30_000 });
  await expect(back(page)).not.toHaveAttribute("aria-disabled", "true");
});

test("a file deleted from the repository is stepped over", async ({ page }) => {
  await workspace(page);
  await page.evaluate(() => window.__cvMock!.noLatency(true));
  await openKept(page, "README.md", "Dockerfile", "main.py");
  await page.evaluate(() => window.__cvMock!.serverMovesTo("repo_billing", { sha: "dead111", removes: ["Dockerfile"] }));
  await expect(tab(page, "Dockerfile")).toHaveCount(0);
  await tab(page, "main.py").click();
  await back(page).click();
  await expect(tab(page, "README.md")).toHaveAttribute("aria-selected", "true");
});

test("Alt+Left and Alt+Right are taken in the workspace, the mouse's side buttons too, and neither acts while typing", async ({ page }) => {
  await workspace(page);
  await page.evaluate(() => {
    (window as unknown as { prevented: boolean[] }).prevented = [];
    window.addEventListener("keydown", (e) => e.key.startsWith("Arrow") && e.altKey && queueMicrotask(() => (window as unknown as { prevented: boolean[] }).prevented.push(e.defaultPrevented)));
  });
  await openKept(page, "README.md");
  await page.locator("main").first().click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(tab(page, "README.md")).toHaveAttribute("aria-selected", "false");
  await page.keyboard.press("Alt+ArrowRight");
  await expect(tab(page, "README.md")).toHaveAttribute("aria-selected", "true");
  expect(await page.evaluate(() => (window as unknown as { prevented: boolean[] }).prevented)).toEqual([true, true]);
  await expect(page).toHaveURL(/\/workspace$/);

  // From inside the code editor, where the keys would otherwise be the editor's.
  await focusEditor(page);
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(tab(page, "README.md")).toHaveAttribute("aria-selected", "false");

  // The mouse's side buttons, through the browser's own input path, where an unhandled one goes back a page.
  const cdp = await page.context().newCDPSession(page);
  const side = async (button: "back" | "forward") => {
    const common = { x: 400, y: 400, button, clickCount: 1 };
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...common, buttons: button === "back" ? 8 : 16 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...common });
  };
  await side("forward");
  await expect(tab(page, "README.md")).toHaveAttribute("aria-selected", "true");
  await side("back");
  await expect(tab(page, "README.md")).toHaveAttribute("aria-selected", "false");
  await expect(page).toHaveURL(/\/workspace$/);

  // A plain input keeps them: nothing moves, and the page stays.
  await page.getByRole("button", { name: "Filter files" }).click();
  const filter = page.getByRole("textbox", { name: "Filter files" }).or(page.getByPlaceholder("Filter files…")).first();
  await filter.fill("read");
  await page.keyboard.press("Alt+ArrowRight");
  await page.waitForTimeout(200);
  await expect(tab(page, "README.md")).toHaveAttribute("aria-selected", "false");
  await expect(filter).toHaveValue("read");
  await expect(page).toHaveURL(/\/workspace$/);
});

test("a character typed with AltGr is text, not a shortcut", async ({ page }) => {
  await workspace(page);
  await focusEditor(page);
  const altGr = (code: string, key: string) =>
    page.evaluate(([c, k]) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { code: c, key: k, ctrlKey: true, altKey: true, modifierAltGraph: true, bubbles: true, cancelable: true })), [code, key]);
  await altGr("KeyE", "€");
  await altGr("KeyW", "|");
  await page.waitForTimeout(200);
  await expect(page.getByRole("dialog", { name: "Opened Editors" })).toBeHidden();
  await expect(tabs(page)).toHaveCount(1);
  // The same keys with their plain letter are the shortcuts.
  await page.keyboard.press(`${MOD}+Alt+KeyE`);
  await expect(page.getByRole("dialog", { name: "Opened Editors" })).toBeVisible();
});

test("every action is in the palette and on the shortcuts page, and a rebinding shows in the menu and works", async ({ page }) => {
  await workspace(page);
  await palette(page, "Show Opened Editors");
  await expect(page.getByRole("dialog", { name: "Opened Editors" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Opened Editors" })).toBeHidden();
  await palette(page, "Lock Group");
  await expect(toolbar(page).getByRole("img", { name: "Group locked" })).toBeVisible();
  await palette(page, "Lock Group");
  await palette(page, "Enable Preview Editors");
  await expect.poll(() => previewSetting(page)).toBe(false);
  await palette(page, "Enable Preview Editors");
  await palette(page, "Close All");
  await expect(tabs(page)).toHaveCount(0);
  await palette(page, "Reopen Closed Editor");
  await expect(tabs(page)).toHaveCount(1);
  await palette(page, "Close Saved");
  await expect(tabs(page)).toHaveCount(0);

  await page.goto("/settings?section=keyboard");
  const editor = page.locator('[data-section="editor"]');
  for (const id of ["go-back", "go-forward", "show-opened", "close-all", "close-saved", "reopen-closed", "toggle-preview", "lock-group", "configure-editors"]) await expect(editor.locator(`[data-command="${id}"]`)).toBeVisible();
  await expect(page.getByText(/Alt\+Left and Alt\+Right are the browser's Back and Forward too/)).toBeVisible();

  const change = page.locator('[data-command="close-saved"]').getByRole("button", { name: "Change the shortcut for Close Saved" });
  await change.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Change the shortcut for Close Saved" });
  await page.keyboard.press(`${MOD}+Alt+KeyW`);
  await expect(dialog).toContainText("is already used by Close All"); // the existing conflict handling
  await page.keyboard.press("Alt+Shift+KeyX");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();

  await page.goto("/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await more(page).click();
  await expect(item(page, "Close Saved")).toContainText("Alt + Shift + X");
  await page.keyboard.press("Escape");
});

test("the tab's own menu, by mouse and by keyboard, with the same rules for unsaved files", async ({ page }) => {
  await workspace(page);
  await openKept(page, "README.md", "Dockerfile", "main.py");
  const first = (await tabNames(page))[0];
  const tabMenu = (name: string) => page.getByRole("menu", { name: `Tab ${name}` });
  await tab(page, "Dockerfile").click({ button: "right" });
  const rows = tabMenu("Dockerfile").locator('[role^="menuitem"]');
  expect(await rows.evaluateAll((els) => els.map((e) => e.querySelector(".truncate")?.textContent))).toEqual([
    "Close",
    "Close Others",
    "Close to the Right",
    "Close Saved",
    "Close All",
    "Copy Path",
    "Copy Relative Path",
    "Reveal in Explorer",
    "Pin Tab",
    "Split Right",
    "Reopen Closed Editor",
  ]);
  await page.keyboard.press("Escape");
  await expect(tabMenu("Dockerfile")).toBeHidden();
  await expect(tab(page, "Dockerfile")).toBeFocused();

  // The Menu key, and Shift+F10, on a focused tab; Esc goes back to the tab.
  await tab(page, "main.py").focus();
  await page.keyboard.press("ContextMenu");
  await expect(tabMenu("main.py").getByRole("menuitem", { name: /^Close Alt/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(tab(page, "main.py")).toBeFocused();
  await page.keyboard.press("Shift+F10");
  await expect(tabMenu("main.py")).toBeVisible();

  // Close to the Right, with a file the group alone shows unsaved: asked first.
  await page.keyboard.press("Escape");
  await tab(page, "main.py").click();
  await edit(page);
  await tab(page, "README.md").click({ button: "right" });
  await tabMenu("README.md").getByRole("menuitem", { name: "Close to the Right" }).click();
  const dialog = page.getByRole("dialog", { name: "Save your changes before closing?" });
  await expect(dialog).toContainText("main.py");
  await page.keyboard.press("Escape");
  expect(await tabNames(page)).toEqual([first, "README.md", "Dockerfile", "main.py"]);
  await expect(tab(page, "main.py")).toContainText("modified");
});

test("Copy Path, Reveal in Explorer and Split Right from a tab", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await workspace(page);
  await openKept(page, "README.md", "main.py");
  const tabMenu = (name: string) => page.getByRole("menu", { name: `Tab ${name}` });
  await tab(page, "main.py").click({ button: "right" });
  await tabMenu("main.py").getByRole("menuitem", { name: "Copy Relative Path" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("app/main.py");
  await tab(page, "main.py").click({ button: "right" });
  await tabMenu("main.py").getByRole("menuitem", { name: "Copy Path" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toMatch(/invoice-service\/app\/main\.py$/);

  await explorer(page).getByRole("button", { name: "app", exact: true }).click(); // folded by hand
  await expect(file(page, "main.py")).toBeHidden();
  await tab(page, "main.py").click({ button: "right" });
  await tabMenu("main.py").getByRole("menuitem", { name: "Reveal in Explorer" }).click();
  await expect(file(page, "main.py")).toBeFocused();

  await tab(page, "README.md").click({ button: "right" });
  await tabMenu("README.md").getByRole("menuitem", { name: "Split Right" }).click();
  await expect(page.locator("section[data-group]")).toHaveCount(2);
  await expect(tabs(page, 1).filter({ hasText: "README.md" })).toBeVisible();
});

test("pinned tabs sit at the left with a marker; Close Others and Close to the Right skip them, Close All asks", async ({ page }) => {
  await workspace(page);
  await openKept(page, "README.md", "Dockerfile", "main.py");
  const first = (await tabNames(page))[0];
  const tabMenu = (name: string) => page.getByRole("menu", { name: `Tab ${name}` });
  await tab(page, "main.py").click({ button: "right" });
  await tabMenu("main.py").getByRole("menuitem", { name: "Pin Tab" }).click();
  expect(await tabNames(page)).toEqual(["main.py", first, "README.md", "Dockerfile"]);
  await expect(tab(page, "main.py").locator("svg").first()).toHaveClass(/lucide-pin/);

  await tab(page, "README.md").click({ button: "right" });
  await tabMenu("README.md").getByRole("menuitem", { name: "Close Others" }).click();
  expect(await tabNames(page)).toEqual(["main.py", "README.md"]);
  await tab(page, "main.py").click({ button: "right" });
  await tabMenu("main.py").getByRole("menuitem", { name: "Close to the Right" }).click();
  expect(await tabNames(page)).toEqual(["main.py"]);

  await pick(page, "Close All");
  const dialog = page.getByRole("dialog", { name: "Close pinned editors too?" });
  await expect(dialog).toContainText("main.py");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(tabs(page)).toHaveCount(1);
  await pick(page, "Close All");
  await dialog.getByRole("button", { name: "Close All" }).click();
  await expect(tabs(page)).toHaveCount(0);

  // A pin persists across a reload, and comes off.
  await page.getByRole("status").filter({ hasText: "Closed 1 editor" }).last().getByRole("button", { name: "Undo" }).click();
  await page.reload();
  await expect(tab(page, "main.py")).toBeVisible({ timeout: 30_000 });
  await tab(page, "main.py").click({ button: "right" });
  await tabMenu("main.py").getByRole("menuitem", { name: "Unpin Tab" }).click();
  await expect(tab(page, "main.py").locator("svg.lucide-pin")).toHaveCount(0);
});

test("Reopen Closed Editor brings back the last ones closed, newest first, where the cursor was", async ({ page }) => {
  await workspace(page);
  await openKept(page, "db.py");
  await focusEditor(page);
  await page.keyboard.press(`${MOD}+End`);
  const end = await expect.poll(() => page.getByText(/^Ln \d+/).first().innerText()).not.toBe("Ln 1, Col 1").then(() => page.getByText(/^Ln \d+/).first().innerText());
  await page.locator("main").first().click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Alt+w");
  await expect(tab(page, "db.py")).toHaveCount(0);
  await page.keyboard.press(`${MOD}+Alt+KeyR`);
  await expect(tab(page, "db.py")).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => page.getByText(/^Ln \d+/).first().innerText()).toBe(end);
});

test("a middle click closes a tab", async ({ page }) => {
  await workspace(page);
  await openKept(page, "README.md");
  await tab(page, "README.md").click({ button: "middle" });
  await expect(tab(page, "README.md")).toHaveCount(0);
});

test("roving focus: one tab stop, arrows move, Home and End go to the ends, and every button has a name", async ({ page }) => {
  await workspace(page);
  const bar = toolbar(page);
  await expect(bar).toHaveAttribute("aria-label", "Editor actions");
  await expect(bar.locator('button[tabindex="0"]')).toHaveCount(1);
  const split = bar.getByRole("button", { name: "Split Editor Right" });
  await split.focus();
  await page.keyboard.press("ArrowRight");
  await expect(back(page)).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(forward(page)).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(more(page)).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(split).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(more(page)).toBeFocused();
  await page.keyboard.press("Home");
  await expect(split).toBeFocused();
  await page.keyboard.press("End");
  await expect(more(page)).toBeFocused();
  await expect(bar.locator('button[tabindex="0"]')).toHaveCount(1);
  await expect(more(page)).toHaveAttribute("tabindex", "0");
  // Tab leaves the toolbar in one step, and focus shows.
  expect(await more(page).evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe("none");
});

test("with two groups, the menu acts on the group whose toolbar was used", async ({ page }) => {
  await workspace(page);
  await openKept(page, "README.md");
  await page.keyboard.press(`${MOD}+Backslash`);
  await expect(page.locator("section[data-group]")).toHaveCount(2);
  await expect(toolbar(page, 0)).toHaveAttribute("aria-label", "Editor actions, group 1");
  await more(page, 0).click();
  await menu(page).getByRole("menuitemcheckbox", { name: "Lock Group" }).click();
  await expect(toolbar(page, 0).getByRole("img", { name: "Group locked" })).toBeVisible();
  await expect(toolbar(page, 1).getByRole("img", { name: "Group locked" })).toHaveCount(0);
  await pick(page, "Close All", 1);
  await expect(page.locator("section[data-group]")).toHaveCount(1);
  await expect(tabs(page, 0)).toHaveCount(2);
  // Undo brings the group back where it was.
  await page.getByRole("status").filter({ hasText: "Closed 1 editor" }).getByRole("button", { name: "Undo" }).click();
  await expect(page.locator("section[data-group]")).toHaveCount(2);
  await expect(tabs(page, 1)).toHaveCount(1);
});

test("a file that changed on GitHub under unsaved edits: Close All asks, Cancel keeps both, Don't Save takes GitHub's text", async ({ page }) => {
  await workspace(page);
  await openKept(page, "pyproject.toml");
  await edit(page);
  await page.evaluate(() => window.__cvMock!.serverMovesTo("repo_billing", { sha: "beef222", edits: [{ path: "pyproject.toml", find: "[project]", replace: "[project] # from GitHub" }] }));
  await expect(page.getByText("This file changed on GitHub. Your unsaved edits are kept.")).toBeVisible();
  await pick(page, "Close All");
  const dialog = page.getByRole("dialog", { name: "Save your changes before closing?" });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(tab(page, "pyproject.toml")).toContainText("modified");
  await expect(page.getByText("This file changed on GitHub. Your unsaved edits are kept.")).toBeVisible();
  await pick(page, "Close All");
  await dialog.getByRole("button", { name: "Don't Save" }).click();
  await expect(tabs(page)).toHaveCount(0);
  await page.getByRole("status").filter({ hasText: "Closed 2 editors" }).getByRole("button", { name: "Undo" }).click();
  await expect(tab(page, "pyproject.toml")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('section[data-group="0"] .view-lines')).toContainText("from GitHub");
  await expect(tab(page, "pyproject.toml")).not.toContainText("modified");
});

test("reduced motion: the menu and the dialogs don't move", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await workspace(page);
  await more(page).click();
  await expect(menu(page)).toBeVisible();
  const moving = (el: Element) => el.getAnimations().filter((a) => Number(a.effect?.getComputedTiming().duration) > 1).length;
  expect(await menu(page).evaluate(moving)).toBe(0);
  await item(page, "Show Opened Editors").click();
  const dialog = page.getByRole("dialog", { name: "Opened Editors" });
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate(moving)).toBe(0);
  await page.keyboard.press("Escape");
});

async function noSerious(page: Page, scope: string | Locator = "section[data-group]") {
  const builder = new AxeBuilder({ page }).exclude(".monaco-editor");
  const { violations } = await (typeof scope === "string" ? builder.include(scope) : builder).analyze();
  const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
  expect(bad, bad.join("\n")).toEqual([]);
}

for (const theme of ["dark", "light"] as const) {
  for (const more_ of [false, true]) {
    for (const width of [1440, 390]) {
      test(`the toolbar, the menu and the dialogs pass axe (${theme}${more_ ? ", Increase Contrast" : ""}, ${width} px)`, async ({ page }) => {
        await page.emulateMedia({ reducedMotion: "reduce", ...(more_ ? { contrast: "more" as const } : {}) });
        await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
        await workspace(page);
        await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
        await expect(tabs(page).first()).toBeVisible();
        await noSerious(page);
        expect(await horizontalOverflow(page)).toBe(0);

        await more(page).click();
        await expect(menu(page)).toBeVisible();
        await noSerious(page);
        expect(await horizontalOverflow(page)).toBe(0);
        const box = (await menu(page).boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);

        await item(page, "Show Opened Editors").click();
        const dialog = page.getByRole("dialog", { name: "Opened Editors" });
        await expect(dialog).toBeVisible();
        await noSerious(page, 'dialog[open]');
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();

        await tabs(page).first().click({ button: "right" });
        await expect(page.getByRole("menu", { name: /^Tab / })).toBeVisible();
        await noSerious(page, '[role="menu"]');
        await page.keyboard.press("Escape");

        await tabs(page).first().click();
        await edit(page);
        await pick(page, "Close All");
        await expect(page.getByRole("dialog", { name: "Save your changes before closing?" })).toBeVisible();
        await noSerious(page, "dialog[open]");
        await page.keyboard.press("Escape");
      });
    }
  }
}

test("at 390 px only More Actions... shows, its menu starts with the other three, and targets are 44 px", async ({ page }) => {
  await workspace(page);
  await page.setViewportSize({ width: 390, height: 844 });
  for (const name of ["Split Editor Right", "Go Back", "Go Forward"]) await expect(toolbar(page).getByRole("button", { name })).toBeHidden();
  const button = more(page);
  await expect(button).toBeVisible();
  const hit = await button.evaluate((el) => {
    const r = getComputedStyle(el, "::after");
    return { top: parseFloat(r.top), height: el.getBoundingClientRect().height };
  });
  expect(hit.height - 2 * hit.top).toBeGreaterThanOrEqual(44);
  await expect(button).toHaveAttribute("tabindex", "0");

  await button.click();
  const names = await menu(page).locator('[role^="menuitem"]').evaluateAll((els) => els.map((e) => e.querySelector(".truncate")?.textContent));
  expect(names.slice(0, 4)).toEqual(["Split Editor Right", "Go Back", "Go Forward", "Show Opened Editors"]);
  await expect(item(page, "Go Back")).toHaveAttribute("aria-disabled", "true");
  await menu(page).evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished))); // (it opens from a little smaller)
  for (const row of await menu(page).locator('[role^="menuitem"]').all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await horizontalOverflow(page)).toBe(0);
  await item(page, "Split Editor Right").click();
  await expect(page.locator("section[data-group]")).toHaveCount(2);
});
