import { test, expect, gotoSignedIn, horizontalOverflow } from "./fixtures";
import type { Page } from "@playwright/test";

// Text is sized in rem on the macOS text styles (globals.css): it follows the browser's own font-size setting, and the
// main screens keep their layout with no horizontal scroll when that setting is raised to 20 px.

const SCREENS = [
  { name: "home", path: "/home", ready: (p: Page) => expect(p.getByRole("heading", { level: 1 })).toBeVisible() },
  { name: "workspace", path: "/workspace", ready: (p: Page) => expect(p.locator(".monaco-editor").first()).toBeVisible() },
  { name: "settings", path: "/settings", ready: (p: Page) => expect(p.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible() },
  { name: "security report", path: "/security/repo_docs", ready: (p: Page) => expect(p.getByRole("heading", { level: 1, name: "Security Report" })).toBeVisible() },
];

/** The browser's default font size (Chrome Settings → Appearance → Font size). */
async function defaultFontSize(page: Page, px: number) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.setFontSizes", { fontSizes: { standard: px, fixed: px } });
}

const bodySize = (page: Page) => page.evaluate(() => getComputedStyle(document.body).fontSize);

test("text follows the browser's default font size", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  expect(await bodySize(page)).toBe("13px"); // Body at the 16 px default
  await defaultFontSize(page, 20);
  await expect.poll(() => bodySize(page)).toBe("16.25px"); // 0.8125rem at 20 px
});

for (const s of SCREENS) {
  test(`${s.name} keeps its layout at a 20 px default font size, 1440 and 390 px wide`, async ({ page }) => {
    await defaultFontSize(page, 20);
    await gotoSignedIn(page, s.path);
    await s.ready(page);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
      await expect.poll(() => horizontalOverflow(page)).toBe(0);
      // The page's main heading is not cut off: its text fits the box it is drawn in.
      const clipped = await page.evaluate(() => {
        const h = document.querySelector<HTMLElement>("main h1");
        return h ? h.scrollWidth > h.clientWidth + 1 && getComputedStyle(h).overflow !== "visible" && !h.classList.contains("truncate") : false;
      });
      expect(clipped).toBe(false);
    }
  });
}

// 200 % browser zoom on a 1440 x 900 window lays the page out at 720 x 450 CSS pixels.
for (const s of SCREENS) {
  test(`${s.name} keeps its layout at 200 % zoom`, async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 450 });
    await gotoSignedIn(page, s.path);
    await s.ready(page);
    await expect.poll(() => horizontalOverflow(page)).toBe(0);
  });
}
