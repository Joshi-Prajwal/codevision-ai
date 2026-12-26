import { test, expect, gotoSignedIn, openRepoInWorkspace } from "./fixtures";

// Revert AI changes and Re-check, in mock mode. Everything here is sample data and says so: nothing is read from or written to GitHub.

const panel = (page: import("@playwright/test").Page) => page.getByRole("region", { name: "Revert AI changes" });
const rowOf = (page: import("@playwright/test").Page, title: string) => panel(page).locator("[data-fix]").filter({ hasText: title });

test("the panel lists every fix with its status chip, PR link and time, marked as sample data", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs");
  const p = panel(page);
  await expect(p.getByRole("heading", { name: "Revert AI changes" })).toBeVisible();
  await expect(p.getByText("Sample data (mock mode).")).toBeVisible();
  const open = rowOf(page, "Unhandled rejection in async route");
  await expect(open.getByText("PR opened", { exact: true })).toBeVisible();
  await expect(open.getByText("PR #3 (sample)")).toBeVisible();
  await expect(open.getByText("1d ago")).toBeVisible();
  await expect(rowOf(page, "Reflected XSS in /search").getByText("Merged", { exact: true })).toBeVisible();
  await expect(rowOf(page, "Wildcard CORS with credentials").getByText("Suggested", { exact: true })).toBeVisible();
  await expect(p.getByRole("button", { name: "Refresh from GitHub" })).toBeVisible();
  await expect(p.getByRole("button", { name: "Undo all open fixes" })).toBeEnabled();
});

test("Undo asks first, states exactly what will happen, and shows the real result", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs");
  const row = rowOf(page, "Unhandled rejection in async route");
  await row.getByRole("button", { name: "Undo fix: Unhandled rejection in async route" }).click();
  const dialog = page.getByRole("dialog", { name: "Undo this fix?" });
  await expect(dialog).toContainText(/Close PR #3 and delete branch codevision\/fix-[0-9a-f]{8}\. Your default branch \(main\) is not touched\./);
  await expect(dialog).toContainText("Nothing is ever pushed to your default branch");

  // Cancelling changes nothing.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row.getByText("PR opened", { exact: true })).toBeVisible();

  await row.getByRole("button", { name: /^Undo fix/ }).click();
  await dialog.getByRole("button", { name: "Close PR and delete branch" }).click();
  const done = page.getByRole("dialog", { name: "Pull request closed" });
  await expect(done).toContainText(/Sample: PR #3 was closed and branch codevision\/fix-[0-9a-f]{8} deleted\. Your default branch \(main\) was not touched\./);
  await done.getByRole("button", { name: "Done" }).click();
  await expect(row.getByText("Closed", { exact: true })).toBeVisible();
  await expect(row.getByRole("button", { name: /^Undo fix/ })).toBeDisabled(); // nothing left to undo
});

test("a pending suggestion is discarded without touching GitHub", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs");
  const row = rowOf(page, "Wildcard CORS with credentials");
  await row.getByRole("button", { name: /^Undo fix/ }).click();
  const dialog = page.getByRole("dialog", { name: "Discard this suggestion?" });
  await expect(dialog).toContainText("Nothing was created on GitHub, so nothing changes there.");
  await dialog.getByRole("button", { name: "Discard suggestion" }).click();
  await page.getByRole("dialog", { name: "Suggestion discarded" }).getByRole("button", { name: "Done" }).click();
  await expect(row.getByText("Discarded", { exact: true })).toBeVisible();
});

test("a merged fix gets a revert pull request and is never called Reverted until GitHub confirms it", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs");
  const row = rowOf(page, "Reflected XSS in /search");
  await row.getByRole("button", { name: /^Undo fix/ }).click();
  const dialog = page.getByRole("dialog", { name: "Revert this fix?" });
  await expect(dialog).toContainText(/Open a pull request that reverts PR #4 on main\. Nothing is pushed to main: the revert only takes effect when you review and merge it\./);
  await dialog.getByRole("button", { name: "Open revert pull request" }).click();
  const done = page.getByRole("dialog", { name: "Revert pull request opened" });
  await expect(done).toContainText("Sample: revert pull request #");
  await expect(done).toContainText("nothing was created on GitHub (mock mode)");
  await expect(done).toContainText("shown as Reverted only after GitHub confirms the revert was merged");
  await done.getByRole("button", { name: "Done" }).click();
  await expect(row.getByText("Merged", { exact: true })).toBeVisible();
  await expect(row.getByText(/^Revert PR #\d+ open$/)).toBeVisible();
  await expect(panel(page).getByText("Reverted", { exact: true })).toHaveCount(0);
  await expect(row.getByRole("button", { name: /^Undo fix/ })).toBeDisabled(); // one revert pull request at a time
});

test("Undo all open fixes states the plan, runs the same rules and says what it skipped and why", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs");
  await panel(page).getByRole("button", { name: "Undo all open fixes" }).click();
  const dialog = page.getByRole("dialog", { name: "Undo all open fixes?" });
  await expect(dialog).toContainText("each open pull request is closed and its codevision/fix-… branch deleted");
  await expect(dialog).toContainText("1 merged fix is skipped");
  await dialog.getByRole("button", { name: /^Undo \d+ open fixes$/ }).click();
  const done = page.getByRole("dialog", { name: "Open fixes undone" });
  await expect(done.getByRole("list", { name: "Undone" }).getByRole("listitem")).toHaveCount(4);
  await expect(done.getByRole("list", { name: "Skipped" })).toContainText("Reflected XSS in /search was skipped: PR #4 was merged. Undo it on its own: that opens a revert pull request you review.");
  await done.getByRole("button", { name: "Done" }).click();
  await expect(rowOf(page, "Unhandled rejection in async route").getByText("Closed", { exact: true })).toBeVisible();
  await expect(rowOf(page, "Wildcard CORS with credentials").getByText("Discarded", { exact: true })).toBeVisible();
  await expect(rowOf(page, "Reflected XSS in /search").getByText("Merged", { exact: true })).toBeVisible();
  await expect(panel(page).getByRole("button", { name: "Undo all open fixes" })).toBeDisabled();
});

test("Refresh from GitHub reads the pull requests and says so", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs");
  const refresh = panel(page).getByRole("button", { name: "Refresh from GitHub" });
  await expect(rowOf(page, "Unhandled rejection in async route")).toBeVisible();
  await expect(refresh).not.toHaveAttribute("aria-busy", "true"); // the read when the page opened has finished
  await refresh.click();
  await expect(page.getByText("Read from GitHub", { exact: true })).toBeVisible();
  await expect(page.getByText(/pull requests? checked \(sample\)/)).toBeVisible();
});

test("Escape closes the confirmation and focus returns to the Undo button", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs");
  const undo = rowOf(page, "Unhandled rejection in async route").getByRole("button", { name: /^Undo fix/ });
  await undo.click();
  await expect(page.getByRole("dialog", { name: "Undo this fix?" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(undo).toBeFocused();
});

// ── Re-check ──────────────────────────────────────────────────────────────────

test("Re-check on a merged fix: Resolved only because the re-check said so", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs");
  const row = rowOf(page, "Reflected XSS in /search");
  await row.getByRole("button", { name: "Re-check: Reflected XSS in /search" }).click();
  await expect(row.getByRole("status")).toContainText("Resolved. Sample: Resolved. The flagged code is gone from main (commit 9fc2a1d)");
});

test("Re-check when the engine can't answer says so and changes nothing", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs?recheck=unavailable");
  const row = rowOf(page, "Reflected XSS in /search");
  await row.getByRole("button", { name: /^Re-check/ }).click();
  await expect(row.getByRole("status")).toContainText("Couldn't re-check. Sample: the review engine couldn't answer, so nothing was changed.");
  await expect(row.getByText("Merged", { exact: true })).toBeVisible();
});

test("Re-check on a finding in the workspace: Still present, with the line, and the finding stays open", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await page.getByRole("button", { name: "Re-check", exact: true }).click();
  await expect(page.getByText(/Sample: still present on main \(commit 9fc2a1d\), now at line \d+\./).first()).toBeVisible();
  await expect(page.getByText(/Still present: re-checked just now on main \(commit 9fc2a1d\), now at line \d+/)).toBeVisible();
  await expect(page.locator("[data-finding='f_bill_jwt']")).toBeVisible(); // still in the open list
});

test("a Resolved finding leaves the open list and shows under Resolved", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs");
  await rowOf(page, "Reflected XSS in /search").getByRole("button", { name: /^Re-check/ }).click();
  await expect(rowOf(page, "Reflected XSS in /search").getByRole("status")).toContainText("Resolved.");
  await page.getByRole("button", { name: "Open in Workspace", exact: true }).click(); // client-side: the sample data keeps the re-check
  const which = page.getByRole("group", { name: "Which findings" });
  await expect(which).toBeVisible();
  await expect(page.locator("[data-finding]").filter({ hasText: "Reflected XSS in /search" })).toHaveCount(0); // not in the open list
  await which.getByRole("button", { name: /^Resolved/ }).click();
  const resolved = page.locator("[data-finding]").filter({ hasText: "Reflected XSS in /search" });
  await expect(resolved).toBeVisible();
  await expect(resolved.getByText("Resolved", { exact: true }).first()).toBeVisible();
});
