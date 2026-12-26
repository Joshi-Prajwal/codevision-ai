import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn, openRepoInWorkspace, horizontalOverflow } from "./fixtures";

// The branch switcher (mock mode): the freshness bar and the header name the branch and commit on screen; the switcher
// searches branches, lists the default branch first and CodeVision's fix branches in their own group, and offers "Scan
// this branch" for a branch without a scan.

async function openSwitcher(page: Page) {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  const trigger = page.getByRole("button", { name: /^Branch main at [0-9a-f]{7}\. Switch branch$/ });
  await expect(trigger).toBeVisible();
  return trigger;
}

test("the header and freshness bar name the branch and commit, and the switcher groups and searches branches", async ({ page }) => {
  const trigger = await openSwitcher(page);
  await expect(page.getByRole("button", { name: /invoice-service, branch main at [0-9a-f]{7}\. Switch repository/ })).toBeVisible();
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Switch branch" });
  const groups = dialog.getByRole("heading", { level: 3 });
  await expect(groups).toHaveText(["Default branch", "Branches", "CodeVision fix branches"]);
  await expect(dialog.getByRole("button", { name: /^main/ })).toHaveAttribute("aria-current", "true");
  await expect(dialog.getByRole("region", { name: "CodeVision fix branches" })).toContainText("codevision/fix-invoice-search-sql-3f1");
  await dialog.getByRole("searchbox", { name: "Search branches" }).fill("ledger");
  await expect(dialog.getByRole("button", { name: /fix\/ledger-rounding/ })).toBeVisible();
  await expect(dialog.getByRole("button", { name: /^main/ })).toHaveCount(0);
  await dialog.getByRole("button", { name: /fix\/ledger-rounding/ }).click();
  await expect(dialog).toContainText("hasn't been scanned here yet");
  await dialog.getByRole("button", { name: "Scan this branch" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Scanning fix/ledger-rounding")).toBeVisible(); // queued, and said so
});

test("the switcher works from the keyboard", async ({ page }) => {
  const trigger = await openSwitcher(page);
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Switch branch" });
  await expect(dialog.getByRole("searchbox", { name: "Search branches" })).toBeFocused();
  await page.keyboard.type("statements");
  // The branches load when the dialog opens: Tab before they are listed has no branch to reach.
  await expect(dialog.getByRole("button", { name: /feature\/statements/ })).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: /feature\/statements/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("button", { name: "Scan this branch" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("a slow answer for the repository left behind does not replace the freshness of the one now shown", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await expect(page.getByRole("complementary", { name: "Explorer" }).getByRole("button", { name: /axum/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Switch branch$/ })).toBeVisible(); // the first repository's freshness is in
  // The sample answers take 140 to 320 ms, at random. Make the first repository's the slowest and the second's the quickest, and
  // pick both within a few milliseconds: the second's answer is in before the first's, which then arrives last (as one request
  // outliving another does against the real server). It used to replace the newer one, and the bar showed nothing.
  await page.evaluate(async () => {
    const random = Math.random;
    const click = (re: RegExp) => ([...document.querySelectorAll('aside[aria-label="Explorer"] button')].find((b) => re.test(b.textContent ?? "")) as HTMLElement).click();
    Math.random = () => 0.999;
    click(/invoice-service/);
    await new Promise((r) => setTimeout(r, 40));
    Math.random = () => 0;
    click(/axum/);
    await new Promise((r) => setTimeout(r, 40));
    Math.random = random;
  });
  await page.waitForTimeout(600); // the slow answer (at most 320 ms after it was asked for) has arrived by now
  await expect(page.getByRole("button", { name: /^Branch main at [0-9a-f]{7}\. Switch branch$/ })).toBeVisible();
});

for (const theme of ["dark", "light"] as const) {
  test(`the branch switcher passes axe and fits 390 px (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
    const trigger = await openSwitcher(page);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
      await page.waitForTimeout(300);
      await trigger.click();
      const dialog = page.getByRole("dialog", { name: "Switch branch" });
      await expect(dialog.getByRole("button", { name: /^main/ })).toBeVisible();
      await page.mouse.move(1, 1);
      await page.waitForTimeout(200);
      const { violations } = await new AxeBuilder({ page }).include("dialog[open]").analyze();
      const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
      expect(bad, bad.join("\n")).toEqual([]);
      expect(await horizontalOverflow(page)).toBe(0);
      await page.keyboard.press("Escape");
      await expect(trigger).toBeVisible();
    }
  });
}
