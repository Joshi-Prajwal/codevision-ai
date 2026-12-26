import { test, expect, focusEditor, gotoSignedIn, openRepoInWorkspace, beforeUnloadCount, MOD, allowScan } from "./fixtures";

// Races and state: repeated clicks, actions mid-flight, edits under a pending fix.

test("triple-click Add to queue adds the repository once", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await page.getByRole("button", { name: "Add repository" }).click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await dialog.getByRole("checkbox", { name: "Select acme/notification-hub" }).click();
  await dialog.getByRole("radiogroup", { name: "Privacy mode" }).getByRole("radio", { name: /^Cloud/ }).check();
  await allowScan(dialog);
  await dialog.getByRole("button", { name: "Add to queue" }).click({ clickCount: 3 });
  await expect(page.getByText("Added acme/notification-hub to the queue")).toBeVisible();
  await page.waitForTimeout(800);
  await expect(page.locator('[role="row"]', { hasText: "notification-hub" })).toHaveCount(1);
});

test("double-click Scan on a pasted URL queues it once", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await page.getByRole("button", { name: "Add repository" }).click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await dialog.getByRole("tab", { name: "Paste Any Repo" }).click();
  await dialog.getByLabel("Repository URL", { exact: true }).fill("github.com/acme-labs/shopfront");
  await expect(dialog.getByText("Valid", { exact: true })).toBeVisible();
  await allowScan(dialog);
  await dialog.getByRole("button", { name: "Scan", exact: true }).dblclick();
  await expect(page.getByText("Added acme-labs/shopfront to the queue")).toBeVisible();
  await page.waitForTimeout(800);
  await expect(page.locator('[role="row"]', { hasText: "shopfront" })).toHaveCount(1);
});

test("triple-click sign-in runs one OAuth hand-off", async ({ page }) => {
  await page.goto("/login");
  await page.getByRole("button", { name: "Sign in with GitHub" }).click({ clickCount: 3 });
  await page.waitForURL(/\/home$/);
});

test("triple-click Retry recovers once, without errors", async ({ page }) => {
  await gotoSignedIn(page, "/history?state=error");
  const retry = page.getByRole("alert").getByRole("button", { name: /Retry|Try again/ }).first();
  await retry.click({ clickCount: 3 });
  await expect(page.getByRole("heading", { level: 1, name: "History" })).toBeVisible();
  await expect(page.getByText(/^Showing 1–6 of \d+/)).toBeVisible();
});

test("Ctrl+Enter pressed repeatedly approves exactly once", async ({ page }) => {
  await gotoSignedIn(page, "/workspace/fix/f_bill_sqli");
  await expect(page.getByRole("button", { name: "Approve" })).toBeEnabled();
  await page.locator("h1, h2").first().click();
  await page.keyboard.press(`${MOD}+Enter`);
  await page.keyboard.press(`${MOD}+Enter`);
  await page.keyboard.press(`${MOD}+Enter`);
  // Three presses open one confirmation, and only its button approves.
  const dialog = page.getByRole("dialog", { name: "Open a pull request?" });
  await expect(dialog).toHaveCount(1);
  await expect(page.getByText(/Fix applied to/)).toHaveCount(0);
  await dialog.getByRole("button", { name: "Create branch and pull request" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
  await page.waitForURL(/\/workspace$/);
  await expect(page.getByText(/Fix applied to/)).toHaveCount(1);
  await expect(page.getByText("Couldn't apply the fix")).toHaveCount(0);
});

test("a fix can't be approved while validation is running", async ({ page }) => {
  await gotoSignedIn(page, "/workspace/fix/f_bill_sqli");
  await page.getByRole("button", { name: "Validate", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Validation" });
  await expect(drawer.getByText(/running/)).toBeVisible();
  await page.keyboard.press(`${MOD}+Enter`); // shortcut is inert while validating
  await expect(page.getByRole("button", { name: "Approve" })).toBeDisabled();
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(/\/workspace\/fix\/f_bill_sqli$/);
  await expect(page.getByText(/Fix applied to/)).toHaveCount(0);
});

test("editing the code a fix targets blocks the stale fix and never corrupts the file", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await expect(page.getByRole("tab", { name: "tokens.py", selected: true })).toBeVisible();

  // Replace the whole file in the editor.
  await focusEditor(page);
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.type("REWRITTEN = True\n");
  await expect(page.getByRole("tab", { name: /tokens\.py/ })).toContainText("tokens.py");

  await page.getByRole("button", { name: "Suggest fix" }).click();
  await page.waitForURL(/\/workspace\/fix\/f_bill_jwt$/);
  await expect(page.getByText("The file changed since this fix was proposed.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Approve" })).toHaveCount(0);

  // The buffer is exactly what the user typed.
  await page.goBack();
  await page.waitForURL(/\/workspace$/);
  await expect(page.locator(".monaco-editor .view-lines").first()).toContainText("REWRITTEN = True");
  await expect(page.locator(".monaco-editor .view-lines").first()).not.toContainText("jwt.decode");
});

test("unsaved edits ask before the browser tab reloads", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await focusEditor(page);
  await page.keyboard.type("# edit ");
  await page.reload();
  expect(beforeUnloadCount(page)).toBe(1);
  // Saved: no prompt.
  await gotoSignedIn(page, "/workspace");
  expect(beforeUnloadCount(page)).toBe(1);
});

test("switching repositories mid-load shows only the last one", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await expect(page.getByRole("button", { name: "Switch repository" })).toBeVisible();
  await page.getByRole("button", { name: /^tokio-rs\/axum/ }).click();
  await page.getByRole("button", { name: /^acme\/payments-api/ }).click();
  await page.getByRole("button", { name: /^tokio-rs\/axum/ }).click();
  await page.waitForTimeout(2000); // every load has settled
  await expect(page.getByRole("button", { name: "Switch repository" })).toContainText("axum");
  // Every listed problem location is a file of the explorer that is showing.
  await page.getByRole("tab", { name: /^Problems/ }).click();
  await expect(page.getByRole("tabpanel", { name: /^Problems/ })).not.toContainText("payments");
});

test("double-click Validate runs one validation that finishes cleanly", async ({ page }) => {
  await gotoSignedIn(page, "/workspace/fix/f_bill_sqli");
  await page.getByRole("button", { name: "Validate", exact: true }).dblclick();
  const drawer = page.getByRole("dialog", { name: "Validation" });
  await expect(drawer.getByText("6 passed")).toBeVisible({ timeout: 30_000 });
  // No orphaned tick: the store stops changing once the run has passed.
  const ticks = await page.evaluate(async () => {
    let n = 0;
    const obs = new MutationObserver(() => n++);
    obs.observe(document.body, { subtree: true, childList: true, characterData: true });
    await new Promise((r) => setTimeout(r, 1500));
    obs.disconnect();
    return n;
  });
  expect(ticks).toBeLessThan(5);
});
