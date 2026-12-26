import { test, expect, gotoSignedIn } from "./fixtures";

// Adding and re-scanning offer exactly two choices, and Security comes with an honest cost note.

test("Add repository offers Code Review only and Code Review + Security, with the note on Security", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await page.getByRole("button", { name: "Add repository" }).first().click();
  const engines = page.getByRole("radiogroup", { name: "Engines" });
  await expect(engines.getByRole("radio")).toHaveCount(2);
  await engines.getByRole("radio", { name: /Code Review only/ }).check();
  await expect(page.getByText(/uses many tokens per scan/)).toHaveCount(0);
  await engines.getByRole("radio", { name: /Code Review \+ Security/ }).check();
  await expect(page.getByText(/uses many tokens per scan/)).toBeVisible();
});

test("Re-scan asks which engines, preselects the last choice and queues the scan", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs");
  await page.getByRole("button", { name: "Re-scan" }).click();
  const dialog = page.getByRole("dialog", { name: /Re-scan/ });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("radiogroup", { name: "Engines" }).getByRole("radio", { checked: true })).toHaveCount(1);
  await dialog.getByRole("radio", { name: /Code Review only/ }).check();
  await expect(dialog.getByRole("radio", { name: /Code Review only/ })).toBeChecked();
  await dialog.getByRole("button", { name: "Start scan" }).click();
  await expect(dialog).toBeHidden();
});

test("Escape closes the re-scan dialog and returns focus to Full scan", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs");
  const full = page.getByRole("button", { name: "Full scan" });
  await full.click();
  await expect(page.getByRole("dialog", { name: /Full scan of/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(full).toBeFocused();
});
