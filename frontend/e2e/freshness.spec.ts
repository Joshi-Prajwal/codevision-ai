import { test, expect, gotoSignedIn, openRepoInWorkspace } from "./fixtures";

// The workspace says which commit it shows and when GitHub has moved on (mock mode: a labelled sample where main is two
// commits ahead and includes the merged sample fix #4), offers Update to latest and a read-only view of the latest file.
// The finding panel shows each chip once and never repeats a sentence.

test("the freshness bar names the scanned commit, how far main moved and the fix PR, and updates in one click", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  const bar = page.getByRole("status").filter({ hasText: "You are viewing the scan of" });
  await expect(bar).toContainText(/You are viewing the scan of a3f9c21\. main is now 2 commits ahead \(includes fix PR #4\)\./);
  await expect(page.getByText("Scanned", { exact: false }).first()).toBeVisible();

  // View latest file needs an open file; then it is a read-only comparison in its own dialog.
  await page.getByRole("tab", { name: /^Findings/ }).click();
  await page.locator("[data-finding] > button").first().click();
  await bar.getByRole("button", { name: "View latest file" }).click();
  const dialog = page.getByRole("dialog", { name: /^Latest / });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Scanned snapshot");
  await expect(dialog).toContainText("e4b71c9");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await bar.getByRole("button", { name: "Update to latest" }).click();
  // The update streams its progress in place of the bar (the sample queue then runs it like any scan).
  await expect(page.getByRole("status").filter({ hasText: "Updating to the latest commit" })).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "Update progress" })).toBeVisible();
  await expect(bar).toBeHidden();
});

test("an open finding shows each chip once, in one wrapping row, without cutting a label", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("tab", { name: /^Findings/ }).click();
  const item = page.locator("[data-finding]").first();
  await item.locator("> button").click();
  await expect(item.getByRole("button", { expanded: true })).toBeVisible();
  for (const label of ["AI suggestion", "Deterministic", "Validated"]) {
    expect(await item.getByText(label, { exact: true }).count()).toBeLessThanOrEqual(1);
  }
  // Every chip shows its whole label (nothing is clipped with an ellipsis).
  const clipped = await item.locator("span.whitespace-nowrap").evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth + 1).length);
  expect(clipped).toBe(0);
});
