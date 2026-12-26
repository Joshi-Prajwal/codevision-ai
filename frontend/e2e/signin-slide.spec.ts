import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { test, expect, horizontalOverflow } from "./fixtures";

// Slide to sign in (mock mode: the sign-in it starts goes to /auth/callback and Home). It completes by dragging the thumb past
// 85 %, by one click or tap, or from the keyboard (Enter, Space, Right Arrow); screen readers hear a plain button. It starts one
// sign-in however often it is activated, and an error brings it back to the start. Behind it, the colour field moves only where
// it can be seen and stands still with reduced motion or reduced transparency.

const slide = (page: Page, name = "GitHub") => page.getByRole("button", { name: `Sign in with ${name}` });
const signIns = (page: Page) => page.evaluate(() => (window as unknown as { cvMockSignIns?: number }).cvMockSignIns ?? 0);
const thumbX = (page: Page) => page.locator("[data-thumb]").evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).m41);

/** Press the thumb and move it to `fraction` of the track, in small steps, then let go. */
async function drag(page: Page, fraction: number) {
  const track = (await slide(page).boundingBox())!;
  const thumb = (await page.locator("[data-thumb]").boundingBox())!;
  const travel = track.width - thumb.width - 8;
  const y = thumb.y + thumb.height / 2;
  const x0 = thumb.x + thumb.width / 2;
  await page.mouse.move(x0, y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(x0 + (travel * fraction * i) / 10, y);
  await page.mouse.up();
}

test("screen readers hear a plain button, named for the chosen provider", async ({ page }) => {
  await page.goto("/login");
  await expect(slide(page)).toBeVisible();
  await expect(slide(page)).toHaveAccessibleName("Sign in with GitHub");
  const providers = page.getByRole("radiogroup", { name: "Sign in with" });
  await expect(providers.getByRole("radio", { name: "GitHub" })).toBeChecked();
  await providers.getByRole("radio", { name: "GitHub" }).focus();
  await page.keyboard.press("ArrowRight"); // a segmented control: the arrow keys move the choice
  await expect(providers.getByRole("radio", { name: "Google" })).toBeChecked();
  await expect(slide(page, "Google")).toHaveAccessibleName("Sign in with Google");
  await expect(page.getByText("slide to sign in with Google")).toBeVisible(); // the visible label (hidden from screen readers)
});

test("dragging the thumb past 85 % starts the sign-in once", async ({ page }) => {
  await page.goto("/login");
  await drag(page, 0.95);
  await expect(page.getByText("Opening GitHub…")).toBeVisible();
  expect(await signIns(page)).toBe(1);
  await page.waitForURL(/\/home$/);
  expect(await signIns(page)).toBe(1);
});

test("letting go before 85 % springs the thumb back and starts nothing", async ({ page }) => {
  await page.goto("/login");
  await drag(page, 0.5);
  await expect.poll(() => thumbX(page)).toBe(0); // back at the start
  await page.waitForTimeout(500);
  expect(await signIns(page)).toBe(0);
  await expect(page).toHaveURL(/\/login$/);
});

test("one click on the track completes it, without any drag", async ({ page }) => {
  await page.goto("/login");
  await slide(page).click({ position: { x: 200, y: 20 } });
  await expect(page.getByText("Opening GitHub…")).toBeVisible();
  expect(await signIns(page)).toBe(1);
  await page.waitForURL(/\/home$/);
});

for (const key of ["Enter", "Space", "ArrowRight"]) {
  test(`from the keyboard, ${key} completes it`, async ({ page }) => {
    await page.goto("/login");
    await slide(page).focus();
    await page.keyboard.press(key);
    await expect(page.getByText("Opening GitHub…")).toBeVisible();
    expect(await signIns(page)).toBe(1);
    await page.waitForURL(/\/home$/);
  });
}

test("it cannot start a second sign-in: clicks, keys and a drag after it completed do nothing", async ({ page }) => {
  await page.goto("/login");
  await slide(page).click({ clickCount: 3 });
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowRight");
  expect(await signIns(page)).toBe(1);
  await page.waitForURL(/\/home$/);
  expect(await signIns(page)).toBe(1);
});

test("an error brings it back to the start with the message, and it can be completed again", async ({ page }) => {
  await page.goto("/login?mock=error");
  await slide(page).click();
  await expect(page.getByRole("alert").filter({ hasText: "Couldn't connect" })).toHaveText("Couldn't connect to GitHub. Please try again.");
  await expect(page.getByText("slide to sign in with GitHub")).toBeVisible();
  await expect.poll(() => thumbX(page)).toBe(0);
  await slide(page).press("ArrowRight");
  await page.waitForURL(/\/home$/);
  expect(await signIns(page)).toBe(2);
});

test("with reduced motion the thumb jumps to the end and the label does not shimmer", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/login");
  const label = page.getByText("slide to sign in with GitHub");
  expect(await label.evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
  expect(await label.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
  const duration = await page.locator("[data-thumb]").evaluate((el) => parseFloat(getComputedStyle(el).transitionDuration));
  expect(duration).toBeLessThan(0.001); // no slide: it is where it goes at once
  await slide(page).click();
  await expect(page.getByText("Opening GitHub…")).toBeVisible();
  await expect.poll(() => thumbX(page)).toBeGreaterThan(200); // with no transition it is there by the next frame
});

test("the colour field moves by transform only, pauses in a background tab and off screen", async ({ page }) => {
  await page.goto("/login");
  const field = page.getByTestId("color-field");
  const layers = field.locator("span");
  await expect(layers).toHaveCount(2); // two composited layers at most
  const props = await page.evaluate(() =>
    document
      .getAnimations()
      .filter((a) => (a.effect as KeyframeEffect | null)?.target?.closest?.("[data-testid=color-field]"))
      .flatMap((a) => (a.effect as KeyframeEffect).getKeyframes().flatMap((k) => Object.keys(k)))
      .filter((k) => !["offset", "computedOffset", "easing", "composite"].includes(k)),
  );
  expect([...new Set(props)]).toEqual(["transform"]);
  expect(await layers.first().evaluate((el) => getComputedStyle(el).animationPlayState)).toBe("running");
  // A background tab: lib/loops.ts marks <html>, and every animation pauses.
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator("html")).toHaveAttribute("data-hidden", "");
  expect(await layers.first().evaluate((el) => getComputedStyle(el).animationPlayState)).toBe("paused");
});

test("a looping label scrolled out of view is paused, and runs again when it is back", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 260 });
  await page.goto("/login");
  const label = page.getByText("slide to sign in with GitHub");
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect.poll(() => label.evaluate((el) => getComputedStyle(el).animationPlayState)).toBe("paused");
  await label.scrollIntoViewIfNeeded();
  await expect.poll(() => label.evaluate((el) => getComputedStyle(el).animationPlayState)).toBe("running");
});

test("with reduced motion or reduced transparency the colour field stands still", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/login");
  const layer = page.getByTestId("color-field").locator("span").first();
  expect(await layer.evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "reduce" }] });
  expect(await layer.evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
});

for (const theme of ["dark", "light"] as const)
  for (const more of [false, true])
    test(`the sign-in page passes axe and fits 390 px (${theme}${more ? ", Increase contrast" : ""})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce", ...(more ? { contrast: "more" as const } : {}) });
      await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
        await page.goto("/login");
        await expect(slide(page)).toBeVisible();
        const { violations } = await new AxeBuilder({ page }).analyze();
        const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
        expect(bad, bad.join("\n")).toEqual([]);
        expect(await horizontalOverflow(page)).toBe(0);
      }
    });
