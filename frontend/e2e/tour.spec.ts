import type { Page } from "@playwright/test";
import { test, expect, seedSession } from "./fixtures";

const TITLES = [
  "Add a repository",
  "Choose where your code may go",
  "Confirm and scan",
  "Findings on exact lines",
  "Explain a finding",
  "A suggested fix",
  "Approve, Reject or Review again",
  "Undo an AI fix",
];
// TOUR_SHOTS=<folder>: also save a screenshot of every step (both themes) there, for review.
const SHOTS = process.env.TOUR_SHOTS;

async function firstRun(page: Page, theme: "dark" | "light" = "dark") {
  await seedSession(page, {}, { freshLayout: true }); // a first run: the layout a new user sees
  await page.evaluate((t) => {
    localStorage.setItem("cv-settings", JSON.stringify({ version: 0, state: { tourDone: false } }));
    localStorage.setItem("cv-theme", t);
  }, theme);
  await page.goto("/home");
}

const tour = (page: Page) => page.getByRole("dialog", { name: TITLES[0] }).or(page.locator("dialog[open]").filter({ hasText: "Step" }));

/** What the tour does to the page behind it: its own backdrop's filter and colour, and the spotlight's dim. */
async function treatment(page: Page) {
  return page.evaluate(() => {
    const d = document.querySelector<HTMLDialogElement>("dialog.cv-tour[open]")!;
    const backdrop = getComputedStyle(d, "::backdrop");
    const spot = d.querySelector<HTMLElement>(".ring-accent");
    return { filter: backdrop.backdropFilter, background: backdrop.backgroundColor, shadow: spot ? getComputedStyle(spot).boxShadow : "" };
  });
}

for (const theme of ["dark", "light"] as const) {
  test(`the first-run tour walks every step on real screens, by keyboard, with no blur (${theme})`, async ({ page }) => {
    await firstRun(page, theme);
    for (const [i, title] of TITLES.entries()) {
      const step = page.getByRole("dialog", { name: title });
      await expect(step).toBeVisible();
      await expect(step.getByText(`Step ${i + 1} of ${TITLES.length}`)).toBeVisible();
      // Every step outlines the real element (sample data has all of them) rather than showing the "not on screen" note.
      await expect(step.locator(".ring-accent")).toHaveCount(1);
      // Nothing behind the tour is blurred, and the tour's own backdrop doesn't dim: the spotlight's dim is a token.
      const t = await treatment(page);
      expect(t.filter).toBe("none");
      expect(t.background).toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
      expect(t.shadow).toMatch(/rgba?\(/);
      await expect(step.locator("[role=document] > span.rotate-45")).toHaveCount(1); // the card's arrow points at the element
      const next = step.getByRole("button", { name: i === TITLES.length - 1 ? "Finish" : "Next" });
      await expect(next).toBeFocused();
      if (i === 0) {
        await page.keyboard.press("Tab"); // focus is visible and stays in the tour
        await page.keyboard.press("Shift+Tab");
        await expect(next).toBeFocused();
        expect(await next.evaluate((el) => el.matches(":focus-visible"))).toBe(true);
      }
      if (title === "Choose where your code may go") {
        // The Add repository dialog stays sharp: no blur on the page behind the tour, a lighter dim over the dialog.
        await expect(page.getByRole("radiogroup", { name: "Privacy mode" })).toBeVisible();
        const add = await page.evaluate(() => {
          const dialogs = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].filter((d) => !d.classList.contains("cv-tour"));
          return dialogs.map((d) => getComputedStyle(d).filter);
        });
        expect(add.every((f) => f === "none")).toBe(true);
        expect((await treatment(page)).shadow).toContain(theme === "dark" ? "0.26" : "0.2");
      }
      if (title === "Findings on exact lines") {
        await expect(page.locator('[data-tour="findings"] [data-finding]').first()).toBeVisible(); // real findings, not placeholders
        await expect(page.locator('[data-tour="findings"] [aria-busy="true"]')).toHaveCount(0);
      }
      if (title === "Approve, Reject or Review again") await expect(page).toHaveURL(/\/workspace\/fix\//);
      if (title === "Undo an AI fix") await expect(page).toHaveURL(/\/repo\//);
      if (SHOTS) {
        await page.waitForTimeout(450); // the spotlight and card settle
        await page.screenshot({ path: `${SHOTS}/${theme}-${i + 1}.png` });
      }
      if (i === 1) {
        await page.keyboard.press("ArrowLeft"); // arrows go back and forward
        await expect(page.getByRole("dialog", { name: TITLES[0] })).toBeVisible();
        await page.keyboard.press("ArrowRight");
        await expect(page.getByRole("dialog", { name: TITLES[1] })).toBeVisible();
        await expect(page.getByRole("dialog", { name: TITLES[1] }).getByRole("button", { name: "Next" })).toBeFocused();
      }
      await page.keyboard.press("Enter");
    }
    await expect(page.getByText("Tour finished")).toBeVisible();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await page.goto("/home");
    await page.waitForTimeout(1200);
    await expect(page.locator("dialog[open]")).toHaveCount(0); // stored as seen
  });
}

test("the tour's late focus check leaves alone a key already pressed: Tab out and Shift+Tab back land on Next", async ({ page }) => {
  await firstRun(page);
  const next = page.getByRole("dialog", { name: TITLES[0] }).getByRole("button", { name: "Next" });
  await expect(next).toBeFocused();
  await page.keyboard.press("Tab");
  await page.waitForTimeout(900); // past the check, which comes 600 ms after the step shows
  await page.keyboard.press("Shift+Tab");
  await expect(next).toBeFocused();
});

test("Esc skips the tour, and Help → Take the tour replays it", async ({ page }) => {
  await firstRun(page);
  await expect(page.getByRole("dialog", { name: TITLES[0] })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await page.getByRole("button", { name: "Help" }).click();
  await page.getByRole("menuitem", { name: "Take the tour" }).click();
  await expect(page.getByRole("dialog", { name: TITLES[0] })).toBeVisible();
  await page.getByRole("dialog", { name: TITLES[0] }).getByRole("button", { name: "Skip tour" }).first().click();
  await expect(tour(page)).toHaveCount(0);
});

test("with reduced motion the spotlight and card don't animate", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await firstRun(page);
  await expect(page.getByRole("dialog", { name: TITLES[0] })).toBeVisible();
  const durations = await page.evaluate(() => {
    const d = document.querySelector("dialog.cv-tour[open]")!;
    return [d.querySelector<HTMLElement>(".ring-accent")!, d.querySelector<HTMLElement>("[role=document]")!].map((el) => getComputedStyle(el).transitionDuration);
  });
  expect(durations.every((x) => x.split(",").every((v) => parseFloat(v) < 0.001))).toBe(true); // (the global rule leaves no transition)
});


test("with no repositories the tour uses the user's own (empty) account and never offers a sample", async ({ page }) => {
  await seedSession(page, {}, { freshLayout: true });
  await page.evaluate(() => localStorage.setItem("cv-settings", JSON.stringify({ version: 0, state: { tourDone: false } })));
  await page.goto("/home?mock=empty");
  const first = page.getByRole("dialog", { name: TITLES[0] });
  await expect(first).toBeVisible();
  await expect(page.getByText("Add your first repository", { exact: true })).toBeVisible();
  await expect(first.locator(".ring-accent")).toHaveCount(1); // the empty state's own Add repository button
  for (const [i, title] of TITLES.entries()) {
    const step = page.getByRole("dialog", { name: title });
    await expect(step).toBeVisible();
    await expect(step).not.toContainText(/sample|demo|pre-scanned/i);
    if (title === "Findings on exact lines") await expect(step).toContainText("This screen is empty until you scan a repository.");
    if (i < TITLES.length - 1) await step.getByRole("button", { name: "Next" }).click();
  }
});
