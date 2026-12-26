import type { Locator, Page } from "@playwright/test";
import { test, expect, focusEditor, gotoSignedIn, openRepoInWorkspace, MOD } from "./fixtures";

// Every shortcut in lib/shortcuts.ts does its job, never fires while typing (except the
// intended Mod combos), G-sequences don't misfire, and modals trap and return focus.

async function workspace(page: Page) {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await expect(page.getByRole("tab", { name: "tokens.py", selected: true })).toBeVisible();
  // Monaco mounts lazily (slow on a cold dev server); the cursor position shows once it has.
  await expect(page.getByText(/^Ln \d+/).first()).toBeVisible({ timeout: 45_000 });
  await page.locator("main").first().click({ position: { x: 5, y: 5 } }); // focus out of fields
}

const explorer = (page: Page) => page.getByRole("complementary", { name: "Explorer" });

test("panel toggles: Mod+B, Mod+J, Alt+B, Ctrl+Alt+B, Mod+`", async ({ page }) => {
  await workspace(page);
  await expect(explorer(page)).toBeVisible();
  await page.keyboard.press(`${MOD}+b`);
  await expect(explorer(page)).toBeHidden();
  await page.keyboard.press(`${MOD}+b`);
  await expect(explorer(page)).toBeVisible();

  // Collapsed panels are 0px and inert (out of the tab order and the accessibility tree).
  const inert = (l: Locator) => l.evaluate((el) => !!el.closest("[inert]"));
  const terminalTab = page.getByRole("tab", { name: /^Terminal/ });
  expect(await inert(terminalTab)).toBe(false);
  await page.keyboard.press(`${MOD}+j`);
  await expect.poll(() => inert(terminalTab)).toBe(true);
  await page.keyboard.press(`${MOD}+j`);
  await expect.poll(() => inert(terminalTab)).toBe(false);

  const aiTab = page.getByRole("tab", { name: /^Chat/ });
  expect(await inert(aiTab)).toBe(false);
  await page.keyboard.press("Alt+b");
  await expect.poll(() => inert(aiTab)).toBe(true);
  await page.keyboard.press(`Control+Alt+b`);
  await expect.poll(() => inert(aiTab)).toBe(false);

  await page.keyboard.press(`${MOD}+Backquote`);
  await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest(".xterm, [data-terminal-focus]"))).toBe(true);
});

test("palette modes: Mod+K, Mod+P, Mod+Shift+K, Mod+Shift+O, Mod+Alt+T; Mod+Shift+F search; Mod+/ shortcuts", async ({ page }) => {
  await workspace(page);
  const palette = page.getByRole("dialog", { name: "Command palette" });
  for (const combo of [`${MOD}+k`, `${MOD}+p`, `${MOD}+Shift+k`, `${MOD}+Shift+o`, `${MOD}+Alt+t`]) {
    await page.keyboard.press(combo);
    await expect(palette, combo).toBeVisible();
    await expect(page.locator("[cmdk-input]")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(palette).toBeHidden();
  }
  await page.keyboard.press(`${MOD}+Shift+f`);
  await expect(page.getByRole("textbox", { name: "Search the repository" })).toBeFocused();
  await page.locator("main").first().click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD}+/`);
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
  await page.keyboard.press(`${MOD}+/`);
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeHidden();
});

test("review keys: F8 / Shift+F8, Alt+] / Alt+[, Alt+W, Mod+S, Mod+I, Mod+Shift+R", async ({ page }) => {
  await workspace(page);
  const ln = page.getByText(/^Ln \d+/).first();
  const start = await ln.textContent();
  await page.keyboard.press("F8");
  await expect(ln).not.toHaveText(start!);
  await page.keyboard.press("Shift+F8");
  await expect(ln).toHaveText(start!);

  await page.getByRole("button", { name: /^passwords\.py/ }).click();
  await expect(page.getByRole("tab", { name: "passwords.py", selected: true })).toBeVisible();
  await page.locator("main").first().click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Alt+BracketRight");
  await expect(page.getByRole("tab", { name: "tokens.py", selected: true })).toBeVisible();
  await page.keyboard.press("Alt+BracketLeft");
  await expect(page.getByRole("tab", { name: "passwords.py", selected: true })).toBeVisible();
  await page.keyboard.press("Alt+w");
  await expect(page.getByRole("tab", { name: "passwords.py" })).toHaveCount(0);

  // Mod+S saves the edited buffer (the "(modified)" marker goes away).
  await page.getByRole("tab", { name: "tokens.py" }).click();
  await focusEditor(page);
  await page.keyboard.type("# x");
  await expect(page.getByRole("tab", { name: /tokens\.py.*modified/ })).toBeVisible();
  await page.keyboard.press(`${MOD}+s`);
  await expect(page.getByRole("tab", { name: /tokens\.py.*modified/ })).toHaveCount(0);

  await page.keyboard.press(`${MOD}+i`);
  await expect(page.getByRole("tab", { name: /^Chat/, selected: true })).toBeVisible();
  await expect(page.getByText(/^Explain line \d+ of tokens\.py/)).toBeVisible();

  await page.locator("main").first().click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD}+Shift+r`);
  await expect(page.getByText(/^Scan queued · /)).toBeVisible();
  await expect(page).toHaveURL(/\/workspace$/); // not a browser hard-reload
});

test("G then S / G then H navigate; slow or broken sequences don't", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await expect(page.getByRole("heading", { name: "Scan queue" })).toBeVisible();
  await page.locator("h1").click();
  await page.keyboard.press("g");
  await page.keyboard.press("x");
  await page.keyboard.press("s");
  await page.waitForTimeout(400);
  await expect(page).toHaveURL(/\/home$/);
  await page.keyboard.press("g");
  await page.waitForTimeout(1200);
  await page.keyboard.press("h");
  await page.waitForTimeout(400);
  await expect(page).toHaveURL(/\/home$/);

  await page.keyboard.press("g");
  await page.keyboard.press("s");
  await page.waitForURL(/\/security$/);
  await page.locator("h1").click();
  await page.keyboard.press("g");
  await page.keyboard.press("h");
  await page.waitForURL(/\/history$/);
  await page.keyboard.press("Alt+ArrowLeft");
  await page.waitForURL(/\/security$/);
});

test("plain and Alt shortcuts never fire while typing", async ({ page }) => {
  await gotoSignedIn(page, "/history");
  const search = page.getByLabel("Search repo, branch or commit", { exact: true });
  await search.click();
  await page.keyboard.type("gsgh");
  await page.keyboard.press("Alt+b");
  await page.waitForTimeout(400);
  await expect(page).toHaveURL(/\/history$/);
  await expect(search).toHaveValue("gsgh");
  // Mod+K is intended to work from a field.
  await page.keyboard.press(`${MOD}+k`);
  await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
  await page.keyboard.type("gs");
  await page.waitForTimeout(400);
  await expect(page).toHaveURL(/\/history$/);
});

test("shortcuts don't act on the page behind an open modal", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await page.getByRole("button", { name: "Add repository" }).click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("tab", { name: "My Repos" }).focus();
  await page.keyboard.press("g");
  await page.keyboard.press("s");
  await page.keyboard.press("Alt+b");
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(/\/home$/);
  await expect(dialog).toBeVisible();
});

async function assertTrap(page: Page, dialog: Locator, presses = 25) {
  for (let i = 0; i < presses; i++) {
    await page.keyboard.press(i % 3 === 2 ? "Shift+Tab" : "Tab");
    const [inside, where] = await dialog.evaluate((d) => [d.contains(document.activeElement), `${d.getAttribute("aria-label") ?? d.textContent?.slice(0, 30)} → ${document.activeElement?.outerHTML.slice(0, 120)}`] as const);
    expect(inside, `focus escaped the dialog after ${i + 1} Tab presses: ${where}`).toBe(true);
  }
}

test("modals trap focus and return it to the trigger", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  const add = page.getByRole("button", { name: "Add repository" }).first();
  await add.click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await expect(dialog).toBeVisible();
  await assertTrap(page, dialog, 40);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(add).toBeFocused();

  const search = page.getByRole("button", { name: /Search files, findings, commands/ });
  await search.click();
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  await assertTrap(page, palette, 10);
  await page.keyboard.press("Escape");
  await expect(search).toBeFocused();

  await page.locator("h1").click();
  await page.keyboard.press(`${MOD}+/`);
  const shortcuts = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(shortcuts).toBeVisible();
  await assertTrap(page, shortcuts, 10);
  await page.keyboard.press("Escape");
  await expect(shortcuts).toBeHidden();

  await page.goto("/security/repo_docs");
  const draft = page.getByRole("button", { name: "Draft private report" });
  await draft.click();
  const report = page.getByRole("dialog", { name: "Draft private report" });
  await expect(report).toBeVisible();
  await assertTrap(page, report, 10);
  await page.keyboard.press("Escape");
  await expect(draft).toBeFocused();

  await page.goto("/workspace/fix/f_bill_sqli");
  const validate = page.getByRole("button", { name: "Validate", exact: true });
  await validate.click();
  const drawer = page.getByRole("dialog", { name: "Validation" });
  await expect(drawer).toBeVisible();
  await assertTrap(page, drawer, 10);
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(page.getByRole("button", { name: /^Validat(e|ing…)$/ })).toBeFocused(); // "Validating…" while the run continues
});

test("Alt+] / Alt+[ only cycle the visible repository's tabs", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  // Leave a tab open in another repository first.
  await page.getByRole("button", { name: /^tokio-rs\/axum/ }).click();
  await expect(page.getByRole("tablist", { name: "Open files" }).getByRole("tab")).not.toHaveCount(0);
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await page.getByRole("button", { name: /^passwords\.py/ }).click();
  await page.locator("main").first().click({ position: { x: 5, y: 5 } });
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press(i % 2 ? "Alt+BracketLeft" : "Alt+BracketRight");
    await expect(page.getByRole("tablist", { name: "Open files" }).getByRole("tab", { selected: true })).toHaveCount(1);
  }
});
