import { test, expect, gotoSignedIn, openRepoInWorkspace } from "./fixtures";

// Seen live: with Settings → Analysis showing only Critical, a repository whose findings were all lower said "No findings —
// clean scan" in the Problems panel while the Findings panel said they were hidden. Neither panel may call that clean.

test("findings hidden by the severity setting are never called a clean scan, in either panel", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=analysis");
  const severity = page.getByRole("radiogroup").filter({ has: page.getByRole("radio", { name: "Low+" }) });
  await severity.getByRole("radio", { name: "Critical" }).click();
  await expect(severity.getByRole("radio", { name: "Critical" })).toHaveAttribute("aria-checked", "true");

  await page.goto("/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /Switch repository$/ }).click();
  await page.getByRole("menuitemradio", { name: /edge-cache/ }).click(); // high, medium and low findings; nothing critical
  await expect(page.getByText(/^\d+ findings? (is|are) hidden$/)).toHaveCount(2); // the Findings panel and Problems
  await expect(page.getByText("No findings — clean scan")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open Settings" }).first()).toBeVisible();
});
