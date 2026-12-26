import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn, horizontalOverflow } from "./fixtures";

// Upload to GitHub code scanning (mock mode, a labelled sample): the dialog says what becomes visible and to whom before
// anything is sent, asks for the security events permission on a private repository (explaining it first), then follows
// GitHub's processing status.

async function openDialog(page: Page, repoId: string) {
  await gotoSignedIn(page, `/reports/${repoId}?view=stored`);
  await page.getByRole("button", { name: "Export findings" }).click();
  await page.getByRole("menuitem", { name: "Upload to GitHub code scanning…" }).click();
  const dialog = page.getByRole("dialog", { name: "Upload to GitHub code scanning?" });
  await expect(dialog).toContainText("Security, then Code scanning");
  return dialog;
}

test("a public repository's open findings upload after the confirmation, and the status follows GitHub", async ({ page }) => {
  const dialog = await openDialog(page, "repo_docs");
  await expect(dialog).toContainText("dismissed and resolved ones are left out");
  const upload = dialog.getByRole("button", { name: /^Upload \d+ results?$/ });
  await expect(upload).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("status")).toContainText("GitHub is processing");
  await expect(dialog.getByRole("status")).toContainText("Complete:", { timeout: 20_000 });
  await expect(dialog.getByRole("button", { name: "Close", exact: true }).last()).toBeVisible(); // the footer's Close (the header has its own)
  await expect(dialog.getByRole("button", { name: /^Upload / })).toHaveCount(0); // sent once
});

test("a private repository asks for the security events permission first, with the reason", async ({ page }) => {
  const dialog = await openDialog(page, "repo_billing");
  await expect(dialog).toContainText("needs GitHub's security events permission");
  await expect(dialog.getByRole("button", { name: /^Upload / })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Grant the permission" }).click();
  const why = page.getByRole("dialog", { name: "Give CodeVision one more GitHub permission?" });
  await expect(why).toContainText("security_events");
  await expect(why).toContainText("Asked only the first time you upload");
  await why.getByRole("button", { name: "Continue to GitHub" }).click();
  await expect(why).toBeHidden();
  await expect(dialog.getByRole("button", { name: /^Upload \d+ results?$/ })).toBeVisible();
});

for (const theme of ["dark", "light"] as const) {
  test(`the code scanning dialog passes axe and fits 390 px (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
    const dialog = await openDialog(page, "repo_billing");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
      await page.mouse.move(1, 1);
      await page.waitForTimeout(300);
      const { violations } = await new AxeBuilder({ page }).include("dialog[open]").analyze();
      const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
      expect(bad, bad.join("\n")).toEqual([]);
      expect(await horizontalOverflow(page)).toBe(0);
      await expect(dialog.getByRole("button", { name: "Grant the permission" })).toBeInViewport();
    }
  });
}
