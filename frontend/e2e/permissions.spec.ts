import AxeBuilder from "@axe-core/playwright";
import { test, expect, gotoSignedIn, horizontalOverflow } from "./fixtures";

// GitHub permissions in Settings (mock mode): every scope with the reason it is asked for and whether the connection has
// it; one used by a single feature is granted only after its reason is shown.

test("each GitHub permission says why, and one is granted only after its reason is shown", async ({ page }) => {
  await gotoSignedIn(page, "/settings");
  await page.getByRole("button", { name: "Permissions" }).click();
  const list = page.getByRole("dialog", { name: "GitHub permissions" });
  for (const scope of ["read:user", "user:email", "repo", "security_events"]) await expect(list.getByText(scope, { exact: true })).toBeVisible();
  const item = list.getByRole("listitem").filter({ hasText: "security_events" }).first(); // (the reason dialog lists it too)
  await expect(item).toContainText("Asked when first used");
  await item.getByRole("button", { name: "Grant it now" }).click();
  const why = page.getByRole("dialog", { name: "Give CodeVision one more GitHub permission?" });
  await expect(why).toContainText("code scanning");
  await expect(why.getByRole("button", { name: "Not now" })).toBeFocused();
  await why.getByRole("button", { name: "Continue to GitHub" }).click();
  await expect(item).toContainText("Granted");
});

for (const theme of ["dark", "light"] as const) {
  test(`the permissions list passes axe and fits 390 px (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
    await gotoSignedIn(page, "/settings");
    await page.getByRole("button", { name: "Permissions" }).click();
    const list = page.getByRole("dialog", { name: "GitHub permissions" });
    await expect(list.getByText("security_events", { exact: true })).toBeVisible();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
      await page.mouse.move(1, 1);
      await page.waitForTimeout(300);
      const { violations } = await new AxeBuilder({ page }).include("dialog[open]").analyze();
      const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
      expect(bad, bad.join("\n")).toEqual([]);
      expect(await horizontalOverflow(page)).toBe(0);
    }
  });
}
