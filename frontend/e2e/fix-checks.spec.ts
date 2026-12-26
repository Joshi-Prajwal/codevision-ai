import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn, openRepoInWorkspace } from "./fixtures";

// "Needs a broader change" (a plan, the files involved, Copy plan, nothing to approve) and what a finding shows once its
// fix was merged ("Fix merged, finding still present" / "Merged, not verified yet"). Mock mode: sample data, says so.

async function openFinding(page: Page, id: string, path = "/workspace") {
  await gotoSignedIn(page, path);
  if (path.startsWith("/repo/")) await page.getByRole("button", { name: "Open in Workspace", exact: true }).first().click();
  else await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("tab", { name: /^Findings/ }).click();
  const item = page.locator(`[data-finding="${id}"]`);
  await item.locator("> button").click();
  return item;
}

test("a finding that needs a broader change shows a numbered plan, the files involved and Copy plan, and nothing to approve", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const item = await openFinding(page, "f_docs_async", "/repo/repo_docs");
  await item.getByRole("button", { name: "Suggest fix" }).click();
  const plan = item.getByRole("region", { name: "Needs a broader change" });
  await expect(plan).toBeVisible();
  await expect(plan.getByText("Sample data")).toBeVisible();
  await expect(plan.getByRole("list", { name: "Remediation plan" }).getByRole("listitem")).toHaveCount(3);
  await expect(plan.getByRole("list", { name: "Files involved" })).toContainText("src/server.ts");
  await expect(item.getByText("Needs broader change").first()).toBeVisible(); // the chip
  await expect(page.getByRole("button", { name: "Approve" })).toHaveCount(0);
  await expect(item.locator("pre, [data-diff]")).toHaveCount(0); // no diff
  await plan.getByRole("button", { name: "Copy plan" }).click();
  await expect(page.getByText("Plan copied")).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toMatch(/^Needs a broader change: /);
  expect(copied).toContain("1. Add one asyncRoute(handler) wrapper");
  expect(copied).toMatch(/Files involved:\r?\n- src\/routes\/docs\.ts/); // (the system clipboard may use CRLF)
});

test("a fix merged and found again by the re-scan: Fix merged, finding still present, and it stays Open", async ({ page }) => {
  const item = await openFinding(page, "f_bill_sqli", "/workspace?state=fix-merged");
  await expect(item.getByText("Merged · still present").first()).toBeVisible();
  const note = item.getByRole("status").filter({ hasText: "Fix merged, finding still present" });
  await expect(note).toContainText("re-scan of commit 9f3e2a1 still reports this finding");
  await expect(item.getByText("Resolved", { exact: true })).toHaveCount(0);
});

test("a fix merged and not checked since: Merged, not verified yet, and Re-check reports what it finds", async ({ page }) => {
  const item = await openFinding(page, "f_bill_secret", "/workspace?state=fix-merged");
  await expect(item.getByText("Merged · not verified").first()).toBeVisible();
  const note = item.getByRole("status").filter({ hasText: "Merged, not verified yet." });
  await expect(note).toContainText("pull request #214");
  await expect(item.getByText("Resolved", { exact: true })).toHaveCount(0);
  await note.getByRole("button", { name: "Re-check" }).click();
  await expect(item.getByRole("status").filter({ hasText: "Fix merged, finding still present" })).toContainText("a re-check after the merge still finds it");
  await expect(item.getByText("Merged · still present").first()).toBeVisible();
});
