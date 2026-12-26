import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn, horizontalOverflow, seedSession } from "./fixtures";
import { PAGES, open } from "./screens";

// Every page: no horizontal page scroll at 1440/1024/768/390, no serious/critical axe
// violations, and every dev state flag renders its state without errors.

// color-contrast runs on every screen in both themes (docs/contrast-audit.md: none fails). Monaco and the terminal are
// third-party canvases, excluded.
const axe = (page: Page) => new AxeBuilder({ page }).exclude(".monaco-editor").exclude(".xterm");

for (const width of [1440, 1024, 768, 390]) {
  test(`no horizontal page scroll at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
    for (const def of PAGES) {
      await open(page, def);
      await page.waitForTimeout(300); // let panels settle after resize observers
      expect(await horizontalOverflow(page), `${def.name} overflows at ${width}px`).toBeLessThanOrEqual(0);
    }
  });
}

for (const def of PAGES) {
  test(`axe: ${def.name} has no serious or critical violations`, async ({ page }) => {
    // Contrast is measured on final colours: with reduced motion (which the app honours) nothing is caught mid-fade, however
    // slow the machine. The contrast audit measures the same way.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page, def);
    await page.waitForTimeout(600);
    const { violations } = await axe(page).analyze();
    const bad = violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => `${v.id} (${v.impact}): ${v.help}\n  ${v.nodes.slice(0, 4).map((n) => n.target.join(" ")).join("\n  ")}`);
    expect(bad, bad.join("\n")).toEqual([]);
  });
}

test.describe("light theme", () => {
  for (const def of PAGES) {
    test(`axe (light): ${def.name}`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" }); // final colours, as above
      await page.goto("/login");
      await page.evaluate(() => localStorage.setItem("cv-theme", "light"));
      await open(page, def);
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      await page.waitForTimeout(600);
      const { violations } = await axe(page).analyze();
      const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 4).map((n) => n.target.join(" ")).join(" | ")}`);
      expect(bad, bad.join("\n")).toEqual([]);
    });
  }
});

// ── State flags (18a–18f) ────────────────────────────────────

const STATE_ROUTES = ["/home", "/workspace", "/repo/repo_docs", "/security", "/security/repo_docs", "/reports/repo_docs", "/history", "/settings"];

for (const path of STATE_ROUTES) {
  test(`?state=loading on ${path} shows a busy live region`, async ({ page }) => {
    await gotoSignedIn(page, `${path}?state=loading`);
    // A busy region, or a live region announcing the load.
    await expect(page.locator('[aria-busy="true"]').or(page.locator("[aria-live]").filter({ hasText: /loading/i })).first()).toBeAttached();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
  });

  test(`?state=error on ${path} shows an alert and Retry recovers`, async ({ page }) => {
    await gotoSignedIn(page, `${path}?state=error`);
    const alert = page.getByRole("alert").filter({ hasText: /\S/ }).first();
    await expect(alert).toBeVisible();
    await alert.getByRole("button", { name: /Retry|Try again/ }).first().click();
    await expect(page.getByRole("alert").filter({ has: page.getByRole("button", { name: /Retry|Try again/ }) })).toHaveCount(0);
  });

  test(`?state=empty on ${path} renders without errors`, async ({ page }) => {
    await gotoSignedIn(page, `${path}?state=empty`);
    await expect(page.locator("main").first()).toBeVisible();
    await page.waitForTimeout(800);
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
  });
}

test("?state=empty dashboard shows the no-repositories state (18a)", async ({ page }) => {
  await gotoSignedIn(page, "/home?state=empty");
  // Assert the empty state itself (the header's "Add repository" button exists whenever the dashboard has rendered, so it proves
  // nothing). The first hit of a route on the dev server compiles it, which can take longer than the default under parallel load:
  // wait for the page's own load state, then give this one assertion room instead of racing the compiler.
  await page.waitForLoadState("load");
  const empty = page.getByText("Add your first repository", { exact: true });
  await expect(empty).toBeVisible({ timeout: 45_000 });
  // One honest action, nothing about samples: the only button in the empty state opens Add repository.
  const state = page.locator("main").getByRole("button");
  await expect(state).toHaveText(["Add repository"]);
  await state.click();
  await expect(page.getByRole("dialog", { name: "Add repository" })).toBeVisible();
  await expect(page.locator("main")).not.toContainText(/sample|demo|pre-scanned/i);
});

test("?state=clean workspace shows a clean scan (18b)", async ({ page }) => {
  await gotoSignedIn(page, "/workspace?state=clean");
  await expect(page.getByText(/No (issues|findings)|clean/i).first()).toBeVisible();
});

test("?state=invalid-url opens Paste Any Repo with the organization message (18f)", async ({ page }) => {
  await gotoSignedIn(page, "/home?state=invalid-url");
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("alert").or(dialog.locator("[aria-live]")).filter({ hasText: /organi[sz]ation|owner/i }).first()).toBeVisible();
});

// ── 404 ──────────────────────────────────────────────────────

test("404: title, escaped path, back link, palette", async ({ page }) => {
  await seedSession(page);
  const res = await page.goto("/securty");
  expect(res?.status()).toBe(404);
  await expect(page).toHaveTitle("Page not found · CodeVision");
  await expect(page.locator("p", { hasText: "Requested path:" })).toHaveText("Requested path: /securty");
  await expect(page.getByRole("link", { name: "/security" })).toBeVisible(); // "Did you mean"
  await expect(page.getByRole("link", { name: "Back to dashboard" })).toBeFocused();
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
});

test("404 signed out points back to sign in", async ({ page }) => {
  await page.goto("/nope");
  await expect(page.getByRole("link", { name: "Back to sign in" })).toBeVisible();
});
