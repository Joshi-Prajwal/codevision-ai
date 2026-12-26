import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn } from "./fixtures";

// Keyboard users can see where they are: every Tab stop in the Revert panel, the Add repository dialog (including its
// tab panel) and the fix review actions shows a focus ring.

async function tabStops(page: Page, n: number) {
  const out: { name: string; ring: boolean }[] = [];
  for (let i = 0; i < n; i++) {
    await page.keyboard.press("Tab");
    out.push(
      await page.evaluate(() => {
        const e = document.activeElement as HTMLElement;
        const cs = getComputedStyle(e);
        const ring = (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) || cs.boxShadow !== "none" || Boolean(e.closest("label,[class*='focus-within']"));
        const name = e.closest(".monaco-editor") ? "EDITOR" : `${e.tagName} ${(e.getAttribute("aria-label") || e.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40)}`;
        return { name, ring };
      }),
    );
  }
  return out;
}

test("the Revert panel's controls are reached in order and each shows focus", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs");
  const refresh = page.getByRole("button", { name: "Refresh from GitHub" });
  await expect(refresh).not.toHaveAttribute("aria-busy", "true");
  await expect(page.getByRole("button", { name: /^Undo fix:/ }).first()).toBeVisible();
  await refresh.focus();
  const stops = await tabStops(page, 4);
  expect(stops.map((s) => s.name)).toEqual([expect.stringContaining("Undo all open fixes"), expect.stringContaining("Re-check"), expect.stringContaining("Undo fix"), expect.stringContaining("Undo fix")]);
  expect(stops.filter((s) => !s.ring)).toEqual([]);
});

test("the Add repository dialog keeps focus inside and shows it on every stop, the tab panel too", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await page.getByRole("button", { name: "Add repository" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await expect(dialog).toBeVisible();
  const stops = await tabStops(page, 8);
  expect(stops.filter((s) => !s.ring)).toEqual([]);
  expect(await page.evaluate(() => Boolean(document.activeElement?.closest("dialog")))).toBe(true);
  await page.getByRole("tab", { name: "My Repos" }).focus();
  await page.keyboard.press("Tab");
  const panel = page.getByRole("tabpanel");
  await expect(panel).toBeFocused();
  expect(await panel.evaluate((e) => getComputedStyle(e).outlineStyle)).not.toBe("none");
});

test("the fix review actions are reachable and show focus", async ({ page }) => {
  await gotoSignedIn(page, "/workspace/fix/f_bill_sqli");
  const validate = page.getByRole("button", { name: "Validate", exact: true });
  await expect(validate).toBeEnabled();
  // The diff loads after the buttons. Once it has, each side is a read-only editor and a tab stop of its own (so the diff
  // can be scrolled by keyboard); walking the order before then raced its loading.
  await expect(page.locator(".monaco-diff-editor .modified .view-lines").first()).toBeVisible();
  await validate.focus();
  const stops = await tabStops(page, 7);
  expect(stops.map((s) => s.name).join(" | ")).toMatch(/Split.*Unified \| EDITOR \| EDITOR \| .*Review again.*Reject.*Approve/);
  expect(stops.filter((s) => !s.ring)).toEqual([]);
});
