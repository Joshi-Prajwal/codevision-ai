import { test, expect, gotoSignedIn, openRepoInWorkspace } from "./fixtures";

// The AI flow in mock mode: explain, suggest a fix, confirm, and the pull request result.
// Everything here is sample data and says so: no pull request is created anywhere.

test("explain → suggest fix → confirm → sample pull request", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await expect(page.getByRole("tab", { name: "tokens.py", selected: true })).toBeVisible();

  // The finding's list row carries the fix's status chip.
  const row = page.locator("[data-finding='f_bill_jwt']");
  await expect(row.getByText("Suggested", { exact: true }).first()).toBeVisible();

  // Explain: the sections, with the attacker view for a security finding, marked as a sample.
  await page.getByRole("button", { name: "Explain", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Attacker view" })).toBeVisible();
  await expect(page.getByText("Sample explanation (mock mode)")).toBeVisible();
  await expect(page.getByRole("button", { name: "Explain again" })).toBeVisible();

  // Suggest fix → the fix review: sample data, explanation, confidence, no sandbox claim for a suggested change in live mode.
  await page.getByRole("button", { name: "Suggest fix" }).click();
  await page.waitForURL(/\/workspace\/fix\/f_bill_jwt$/);
  await expect(page.getByText("Sample data", { exact: true })).toBeVisible();
  await expect(page.getByText("Confidence", { exact: true })).toBeVisible();

  // Approve asks first, naming the branch and saying the default branch is not touched.
  await page.getByRole("button", { name: "Approve" }).click();
  const dialog = page.getByRole("dialog", { name: "Open a pull request?" });
  await expect(dialog).toContainText(/codevision\/fix-[0-9a-f]{8}/);
  await expect(dialog).toContainText("is not touched");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/\/workspace\/fix\/f_bill_jwt$/);
  await expect(page.getByRole("button", { name: "Approve" })).toBeEnabled(); // cancelling changed nothing

  await page.getByRole("button", { name: "Approve" }).click();
  await dialog.getByRole("button", { name: "Create branch and pull request" }).click();
  const result = page.getByRole("dialog", { name: "Sample pull request" });
  await expect(result).toContainText(/Sample pull request #\d+ on codevision\/fix-[0-9a-f]{8}/);
  await expect(result).toContainText("nothing was created on GitHub");
  await result.getByRole("button", { name: "Done" }).click();
  await page.waitForURL(/\/workspace$/);
  await expect(page.getByText(/Fix applied to tokens\.py/)).toBeVisible();
});

test("a finding with no suggested change says there is no automatic fix", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  // Find an open finding that has no sample fix: asking for one reports honestly.
  const rows = page.locator("[data-finding]");
  await expect(rows.first()).toBeVisible();
  const count = await rows.count();
  let found = false;
  for (let i = 0; i < count && !found; i++) {
    const row = rows.nth(i);
    if ((await row.getByText(/^(Suggested|Rejected|Approved|PR opened)$/).count()) > 0) continue; // it has a fix
    await row.getByRole("button").first().click();
    await row.getByRole("button", { name: "Suggest fix" }).click();
    await expect(row.getByText("Sample data: this sample finding has no suggested change.").first()).toBeVisible();
    await expect(row.getByText("No automatic fix", { exact: true }).first()).toBeVisible();
    found = true;
  }
  expect(found, "the sample repository has a finding without a suggested change").toBe(true);
});

test("chat replies in mock mode are marked as samples", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("button", { name: "Explain this file" }).click();
  await expect(page.getByText("Sample reply").first()).toBeVisible();
});
