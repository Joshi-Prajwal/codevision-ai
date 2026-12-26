import AxeBuilder from "@axe-core/playwright";
import { test, expect, gotoSignedIn, horizontalOverflow, seedSession } from "./fixtures";
import type { Page } from "@playwright/test";

// Settings → Appearance → Glass effect: every slider step applies at once and survives a reload, 0 % is fully solid, and
// the OS preferences win where they should (reduced transparency until the user chooses, high contrast always). The suite
// may run at any CV_GLASS level, so each test starts from the setting it needs.

const STEPS = [0, 10, 20, 30, 40, 50, 70, 100];

/** The level on <html>, what the top bar (docked glass: translucent, never blurred) really draws, and the blur of the
 * preview's floating menu (popover glass). */
async function applied(page: Page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    const bar = document.querySelector<HTMLElement>("header.glass-base")!;
    const cs = getComputedStyle(bar);
    const backdrop = getComputedStyle(document.body, "::before");
    const popover = document.querySelector<HTMLElement>("[aria-label='Glass preview'] .glass-popover");
    return {
      popoverFilter: popover ? getComputedStyle(popover).backdropFilter : "",
      level: root.style.getPropertyValue("--glass-level"),
      off: root.dataset.glass === "off",
      filter: cs.backdropFilter,
      background: cs.backgroundColor,
      backdrop: backdrop.display,
    };
  });
}
/** Fully solid: no blur layer, an opaque fill, no backdrop glow. */
const solid = (a: Awaited<ReturnType<typeof applied>>) => a.off && a.filter === "none" && !/rgba|\/ 0\.|color\(srgb [\d. ]+ \/ 0\./.test(a.background) && a.backdrop === "none";

async function appearance(page: Page, glass?: number) {
  await seedSession(page);
  await page.evaluate((g) => {
    localStorage.removeItem("cv-glass-touched");
    if (g === undefined) {
      const saved = JSON.parse(localStorage.getItem("cv-settings") ?? "{}");
      delete saved.state?.["workbench.glassEffect"];
      localStorage.setItem("cv-settings", JSON.stringify(saved));
    } else {
      const saved = JSON.parse(localStorage.getItem("cv-settings") ?? "{}");
      localStorage.setItem("cv-settings", JSON.stringify({ version: 0, ...saved, state: { ...saved.state, "workbench.glassEffect": g } }));
      localStorage.setItem("cv-glass-touched", "1");
    }
  }, glass);
  await page.goto("/settings?section=appearance");
  await expect(page.getByRole("slider", { name: "Glass effect" })).toBeVisible();
}
const slider = (page: Page) => page.getByRole("slider", { name: "Glass effect" });

test("every step applies at once by keyboard, the value survives a reload, and 0 % is fully solid", async ({ page }) => {
  await appearance(page, 40);
  const s = slider(page);
  await s.focus();
  await page.keyboard.press("Home");
  await expect(page.locator("output[for=glass-effect]")).toHaveText("0 %");
  await expect.poll(async () => solid(await applied(page))).toBe(true);
  for (const [i, step] of STEPS.entries()) {
    if (i > 0) await page.keyboard.press("ArrowRight");
    await expect(s).toHaveAttribute("aria-valuetext", `${step} percent`);
    await expect.poll(async () => (await applied(page)).level).toBe(String(step / 100));
    if (step > 0) {
      const a = await applied(page);
      expect(a.off).toBe(false);
      expect(a.filter, "docked glass is never blurred").toBe("none");
      expect(a.background, "docked glass is translucent").toMatch(/rgba|\/ 0\.|color\(srgb [\d. ]+ \/ 0\./);
      expect(a.popoverFilter, "floating glass blurs what is behind it").toMatch(/blur\(/);
    }
  }
  // 70 %, then a reload: the saved level is applied before the first paint.
  await page.keyboard.press("ArrowLeft");
  await expect(s).toHaveAttribute("aria-valuetext", "70 percent");
  await page.reload();
  await expect(slider(page)).toHaveAttribute("aria-valuetext", "70 percent");
  expect((await applied(page)).level).toBe("0.7");
});

test("the live preview uses the app's own glass and follows the slider", async ({ page }) => {
  await appearance(page, 100);
  const menu = page.getByRole("img", { name: "Glass preview" }).locator(".glass-popover");
  const alphaOf = () => menu.evaluate((el) => getComputedStyle(el).backgroundColor);
  const at100 = await alphaOf();
  await slider(page).focus();
  await page.keyboard.press("Home");
  await expect.poll(alphaOf).not.toBe(at100);
  expect(await menu.evaluate((el) => getComputedStyle(el).backdropFilter)).toBe("none");
});

test("reduced transparency keeps surfaces solid until the user chooses a level", async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "reduce" }] });
  await appearance(page); // never touched: the default 40 % stands, so the OS preference wins
  expect(solid(await applied(page))).toBe(true);
  await expect(page.getByText("Your system asks for reduced transparency")).toBeVisible();
  await slider(page).focus();
  await page.keyboard.press("End"); // the user's own choice
  await expect.poll(async () => (await applied(page)).level).toBe("1");
  await page.reload();
  await expect(slider(page)).toBeVisible();
  expect((await applied(page)).level).toBe("1");
});

test("high contrast (forced colours) keeps every surface solid at any level", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await appearance(page, 100);
  const a = await applied(page);
  expect(a.level).toBe("0");
  expect(a.filter).toBe("none");
  await expect(page.getByText("High contrast is on, so every surface is solid.")).toBeVisible();
});

test("a browser without backdrop-filter gets the solid surfaces", async ({ page }) => {
  await page.addInitScript(() => {
    const supports = CSS.supports.bind(CSS);
    CSS.supports = ((a: string, b?: string) => (/backdrop-filter/.test(a) ? false : b === undefined ? supports(a) : supports(a, b))) as typeof CSS.supports;
  });
  await appearance(page, 100);
  expect((await applied(page)).level).toBe("0");
  await expect(page.getByText("This browser can't blur what is behind a panel")).toBeVisible();
});

test("the settings editor accepts only the slider's steps, with the reason", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=all");
  const row = page.locator('[data-setting="workbench.glassEffect"]');
  const box = row.getByRole("textbox");
  await box.fill("55");
  await box.press("Enter");
  await expect(row.getByText("Glass effect must be one of 0, 10, 20, 30, 40, 50, 70, 100.")).toBeVisible();
  await expect(box).toHaveAttribute("aria-invalid", "true");
  await box.fill("70");
  await box.press("Enter");
  await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--glass-level"))).toBe("0.7");
});

for (const theme of ["dark", "light"] as const) {
  test(`the Glass effect controls pass axe and fit 390 px at 0 and 100 % (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
    for (const glass of [0, 100]) {
      await appearance(page, glass);
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
        await slider(page).scrollIntoViewIfNeeded(); // axe counts a label scrolled out of its container as hidden
        await page.waitForTimeout(300);
        // The Glass effect block: its row, the note and the live preview (axe counts a label scrolled out of view as hidden).
        const { violations } = await new AxeBuilder({ page }).include("div:has(> div > div > #glass-effect-label)").analyze();
        const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
        expect(bad, `${glass} % at ${width}px\n${bad.join("\n")}`).toEqual([]);
        expect(await horizontalOverflow(page)).toBe(0);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
    }
  });
}

/** Seeds a Glass effect level the user chose, then opens a path. */
async function atLevel(page: Page, glass: number, path: string) {
  await seedSession(page);
  await page.evaluate((g) => {
    const saved = JSON.parse(localStorage.getItem("cv-settings") ?? "{}");
    localStorage.setItem("cv-settings", JSON.stringify({ version: 0, ...saved, state: { ...saved.state, "workbench.glassEffect": g } }));
    localStorage.setItem("cv-glass-touched", "1");
  }, glass);
  await page.goto(path);
}
const opaque = (c: string) => !/rgba|\/ 0\.|color\(srgb [\d. ]+ \/ 0\./.test(c);

test("content cards are solid at every level; only the functional layer is glass", async ({ page }) => {
  for (const glass of [0, 40, 100]) {
    await atLevel(page, glass, "/home");
    await expect(page.getByRole("region", { name: "Summary" })).toBeVisible();
    const cards = await page.locator(".card").evaluateAll((els) => els.map((el) => ({ bg: getComputedStyle(el).backgroundColor, filter: getComputedStyle(el).backdropFilter })));
    expect(cards.length, `cards at ${glass} %`).toBeGreaterThan(3);
    for (const c of cards) {
      expect(opaque(c.bg), `card fill at ${glass} %: ${c.bg}`).toBe(true);
      expect(c.filter).toBe("none");
    }
    expect(await page.locator(".glass-raised").count()).toBe(0);
  }
});

test("floating glass blurs about 24 px with saturate 1.4 at 100 %; docked glass never blurs", async ({ page }) => {
  await appearance(page, 100);
  const filters = await page.evaluate(() => ({
    popover: getComputedStyle(document.querySelector("[aria-label='Glass preview'] .glass-popover")!).backdropFilter,
    bar: getComputedStyle(document.querySelector("header.glass-base")!).backdropFilter,
  }));
  expect(filters.popover).toMatch(/blur\(24px\) saturate\(1\.4\)/);
  expect(filters.bar).toBe("none");
});

test("the scroll edge shows only while content is scrolled under the top of the page", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 520 });
  await atLevel(page, 40, "/home");
  await expect(page.getByRole("region", { name: "Summary" })).toBeVisible();
  const main = page.locator("main#main");
  const edge = () => page.locator("main#main > .scroll-edge").evaluate((el) => Number(getComputedStyle(el, "::before").opacity));
  expect(await main.evaluate((el) => el.scrollHeight > el.clientHeight + 100)).toBe(true);
  await expect.poll(edge).toBe(0);
  await main.evaluate((el) => el.scrollTo(0, 200));
  await expect.poll(edge).toBe(1);
  await main.evaluate((el) => el.scrollTo(0, 0));
  await expect.poll(edge).toBe(0);
});

/** The alpha of the inset shadow drawn 1 px right and down (the edge light), or null when there is none. */
function insetAlpha(shadow: string) {
  const m = /((?:rgba?|color)\([^)]*\)) 1px 1px 0px 0px inset/.exec(shadow);
  if (!m) return null;
  const c = m[1];
  const a = /\/\s*([\d.]+)\s*\)$/.exec(c) ?? /rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)/.exec(c);
  return a ? Number(a[1]) : 1;
}

test("floating glass catches light on its top-left edge at the level's strength; docked glass keeps an even hairline", async ({ page }) => {
  const shadows = () =>
    page.evaluate(() => ({
      floating: getComputedStyle(document.querySelector("[aria-label='Glass preview'] .glass-popover")!).boxShadow,
      docked: getComputedStyle(document.querySelector("header.glass-base")!).boxShadow,
    }));
  await appearance(page, 100);
  const full = await shadows();
  expect(insetAlpha(full.floating), full.floating).toBeGreaterThan(0.1); // the light on the top-left edge
  expect(full.floating).toMatch(/0px -12px 20px -16px inset/); // the soft shade inside the lower edge
  expect(insetAlpha(full.docked), full.docked).toBeNull(); // docked chrome: the even hairline only
  await appearance(page, 0);
  const solid = await shadows();
  expect(insetAlpha(solid.floating), solid.floating).toBe(0); // gone at 0 %
});
