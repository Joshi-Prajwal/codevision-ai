import { test, expect, gotoSignedIn, horizontalOverflow, seedSession } from "./fixtures";
import type { Page } from "@playwright/test";

// Accessibility defaults: the theme follows the OS until the person chooses one, the setting has one label ("System"),
// and every icon-only button can be hit at Apple's minimum size: 28 x 28 on desktop, 44 x 44 below 640 px.

const applied = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme ?? "dark");

for (const os of ["light", "dark"] as const) {
  test(`with no saved theme the app follows a ${os} OS, and the setting says System`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: os });
    await page.addInitScript(() => localStorage.removeItem("cv-theme"));
    await gotoSignedIn(page, "/settings?section=appearance");
    await expect.poll(() => applied(page)).toBe(os);
    await expect(page.getByRole("radio", { name: "System" })).toBeChecked();
    await page.goto("/settings?section=all");
    const row = page.locator('[data-setting="workbench.colorTheme"]');
    await expect(row.getByRole("combobox")).toHaveValue("system");
    await expect(row.getByRole("option", { name: "System" })).toBeAttached();
    expect(await row.getByRole("option", { name: "Follow the system" }).count()).toBe(0);
  });
}

test("a saved Dark or Light choice is kept over the OS, across a reload", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await gotoSignedIn(page, "/settings?section=appearance");
  await page.getByRole("radio", { name: "Dark" }).click();
  await expect.poll(() => applied(page)).toBe("dark");
  await page.reload();
  await expect(page.getByRole("radio", { name: "Dark" })).toBeChecked();
  expect(await applied(page)).toBe("dark");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.getByRole("radio", { name: "Light" }).click();
  await page.reload();
  await expect(page.getByRole("radio", { name: "Light" })).toBeChecked();
  expect(await applied(page)).toBe("light");
});

/** Every visible icon-only button that is narrower or shorter than `min`, counting its invisible ::after hit area. */
function smallTargets(page: Page, min: number) {
  return page.evaluate((min) => {
    const px = (v: string) => (v === "auto" ? 0 : parseFloat(v) || 0);
    return Array.from(document.querySelectorAll<HTMLElement>("button"))
      .filter((b) => {
        const r = b.getBoundingClientRect();
        if (!r.width || !r.height || b.closest("[inert], [aria-hidden=true], .monaco-editor")) return false;
        return !b.textContent?.trim() && b.querySelector("svg");
      })
      .map((b) => {
        const r = b.getBoundingClientRect();
        const a = getComputedStyle(b, "::after");
        const grow = a.position === "absolute" && a.content !== "none" ? { x: -px(a.left) - px(a.right), y: -px(a.top) - px(a.bottom) } : { x: 0, y: 0 };
        return { name: b.getAttribute("aria-label") ?? b.title ?? "?", w: Math.round(r.width + Math.max(0, grow.x)), h: Math.round(r.height + Math.max(0, grow.y)) };
      })
      .filter((t) => t.w < min - 0.5 || t.h < min - 0.5)
      .map((t) => `${t.name} ${t.w}x${t.h}`);
  }, min);
}

const SCREENS: [string, (p: Page) => Promise<void>][] = [
  ["/home", (p) => expect(p.getByRole("heading", { level: 1 })).toBeVisible()],
  ["/workspace", (p) => expect(p.locator(".monaco-editor").first()).toBeVisible()],
  ["/settings", (p) => expect(p.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible()],
  ["/security/repo_docs", (p) => expect(p.getByRole("heading", { level: 1, name: "Security Report" })).toBeVisible()],
];

for (const [width, min] of [
  [1440, 28],
  [390, 44],
] as const) {
  test(`icon buttons can be hit at ${min} x ${min} at ${width} px, with no horizontal scroll`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
    await seedSession(page);
    for (const [path, ready] of SCREENS) {
      await page.goto(path);
      await ready(page);
      expect(await smallTargets(page, min), path).toEqual([]);
      expect(await horizontalOverflow(page), path).toBe(0);
      // The top bar's own controls stay on screen (found in the live review: the security report's bar pushed them off).
      for (const name of [/^Notifications/, /^Account menu$/]) {
        const box = await page.getByRole("banner").getByRole("button", { name }).boundingBox();
        expect(box && box.x >= 0 && box.x + box.width <= width + 0.5, `${path}: ${name} on screen`).toBe(true);
      }
    }
  });
}

test("the account menu offers the same three choices and marks the saved one, System included", async ({ page }) => {
  // (found in the live review: the menu offered only Dark and Light, and marked Dark while the saved choice was System)
  await page.addInitScript(() => localStorage.removeItem("cv-theme"));
  await gotoSignedIn(page, "/home");
  await page.getByRole("button", { name: "Account menu" }).click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitemradio", { name: "System" })).toHaveAttribute("aria-checked", "true");
  await expect(menu.getByRole("menuitemradio", { name: "Dark" })).toHaveAttribute("aria-checked", "false");
  await menu.getByRole("menuitemradio", { name: "Light" }).click();
  await expect.poll(() => applied(page)).toBe("light");
  await page.getByRole("button", { name: "Account menu" }).click();
  await expect(page.getByRole("menu").getByRole("menuitemradio", { name: "Light" })).toHaveAttribute("aria-checked", "true");
});
