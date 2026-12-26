import { test, expect, gotoSignedIn } from "./fixtures";
import type { Page } from "@playwright/test";

// Motion (docs/motion.md): dialogs, menus, toasts and tab indicators move by transform and opacity only; focus lands in a
// dialog at once and Esc closes it mid-animation; with reduced motion nothing moves; toasts pause on hover and focus.

/** The properties that the running animations and transitions of the element(s) matching `selector` (and their insides)
 * touch; display and overlay are a dialog's discrete steps. */
function animatedProperties(page: Page, selector: string) {
  return page.evaluate((selector) =>
    document.getAnimations().filter((a) => ((a.effect as KeyframeEffect).target as Element | null)?.closest(selector)).flatMap((a) => {
      const props = a instanceof CSSTransition ? [a.transitionProperty] : (a.effect as KeyframeEffect).getKeyframes().flatMap((k) => Object.keys(k));
      return props.filter((p) => !["offset", "easing", "composite", "computedOffset", "display", "overlay"].includes(p));
    }),
  selector);
}
const onlyTransformAndOpacity = (props: string[]) => props.filter((p) => p !== "transform" && p !== "opacity");

async function home(page: Page) {
  await gotoSignedIn(page, "/home");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

test("a dialog scales in by transform and opacity, takes focus at once, and Esc closes it mid-animation", async ({ page }) => {
  await home(page);
  const opener = page.getByRole("button", { name: "Add repository" }).first();
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  // At once, mid-animation: focus is already inside, and only transform and opacity are moving.
  const now = await page.evaluate(() => ({ inside: !!document.activeElement?.closest("dialog[open]"), moving: document.getAnimations().filter((a) => ((a.effect as KeyframeEffect).target as Element | null)?.closest("dialog")).length }));
  expect(now.inside).toBe(true);
  expect(now.moving).toBeGreaterThan(0);
  expect(onlyTransformAndOpacity(await animatedProperties(page, "dialog"))).toEqual([]);
  await page.keyboard.press("Escape");
  // In the same instant: a dialog still fading out is already inert and hidden (Esc closes it in the browser itself).
  expect(await page.evaluate(() => [...document.querySelectorAll("dialog")].filter((d) => getComputedStyle(d).display !== "none").every((d) => d.inert && d.getAttribute("aria-hidden") === "true"))).toBe(true);
  // Closing: no longer found (inert and aria-hidden at once), and focus is back on the opener without waiting.
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("menus scale in from their trigger's edge by transform and opacity", async ({ page }) => {
  await home(page);
  await page.getByRole("button", { name: "Account menu" }).click();
  const menu = page.getByRole("menu").first();
  await expect(menu).toBeVisible();
  expect(await menu.evaluate((el) => getComputedStyle(el).transformOrigin)).not.toBe("50% 50%");
  expect(onlyTransformAndOpacity(await animatedProperties(page, "[role=menu]"))).toEqual([]);
});

test("the tab indicator slides between tabs by transform only", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await expect(page.getByRole("tab", { name: /^Terminal/ })).toBeVisible();
  const bar = page.getByRole("tablist", { name: "Panel" }).locator("[data-tab-indicator]");
  const before = await bar.evaluate((el) => getComputedStyle(el).transform);
  // Every transition the indicator starts, recorded as it starts.
  await bar.evaluate((el) => {
    const seen: string[] = ((window as unknown as { cvMoved: string[] }).cvMoved = []);
    el.addEventListener("transitionrun", (e) => seen.push((e as TransitionEvent).propertyName));
  });
  await page.getByRole("tab", { name: /^Review Log/ }).click(); // (Problems is selected at first)
  await expect.poll(() => page.evaluate(() => (window as unknown as { cvMoved: string[] }).cvMoved)).toEqual(["transform"]);
  await expect.poll(() => bar.evaluate((el) => getComputedStyle(el).transform)).not.toBe(before);
});

test("the command palette scales in and out, and focus returns to its opener after the exit", async ({ page }) => {
  await home(page);
  const search = page.getByRole("button", { name: /^Search files, findings, commands/ });
  await search.focus();
  await page.keyboard.press("Enter");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  expect(onlyTransformAndOpacity(await animatedProperties(page, "[cmdk-dialog], [cmdk-overlay]"))).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  await expect(search).toBeFocused();
  // Still there once the closing animation has ended and the palette has unmounted.
  await expect(page.locator("[cmdk-dialog]")).toHaveCount(0);
  await expect(search).toBeFocused();
});

test("toasts rise by transform and opacity and pause while hovered or focused", async ({ page }) => {
  await page.clock.install();
  await home(page);
  await page.getByRole("button", { name: "Re-scan tokio-rs/axum" }).click();
  const toast = page.getByRole("status").filter({ hasText: /^Scan queued/ });
  await expect(toast).toBeVisible();
  expect(onlyTransformAndOpacity(await animatedProperties(page, "[data-toast]"))).toEqual([]);
  // Hovered: it stays far past its 5 seconds.
  await toast.hover();
  await page.clock.runFor(12_000);
  await expect(toast).toBeVisible();
  // Keyboard focus in it: it stays too.
  await page.mouse.move(0, 0);
  await toast.getByRole("button", { name: "Dismiss notification" }).focus();
  await page.clock.runFor(12_000);
  await expect(toast).toBeVisible();
  // Neither: it closes by itself.
  await page.locator("body").focus();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.clock.runFor(6_000);
  await expect(toast).toHaveCount(0);
});

test("with reduced motion nothing moves by transform", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await home(page);
  await page.getByRole("button", { name: "Add repository" }).first().click();
  await expect(page.getByRole("dialog", { name: "Add repository" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Account menu" }).click();
  const moving = await page.evaluate(() =>
    document
      .getAnimations()
      .filter((a) => a.playState === "running" && Number(a.effect?.getComputedTiming().duration ?? 0) > 1)
      .flatMap((a) => (a instanceof CSSTransition ? [a.transitionProperty] : (a.effect as KeyframeEffect).getKeyframes().flatMap((k) => Object.keys(k))))
      .filter((p) => p === "transform" || p === "translate" || p === "scale"),
  );
  expect(moving).toEqual([]);
});

// ── Motion everywhere (docs/motion.md): every screen's own motion moves by transform and opacity only ──

/** Every property that any animation or transition running on the page touches, less the bookkeeping keys. A colour that changes
 *  with the 120 ms default (focus, hover) is a colour change, not movement (docs/motion.md), so a short colour transition is left out. */
function allAnimatedProperties(page: Page) {
  return page.evaluate(() => [
    ...new Set(
      document.getAnimations().flatMap((a) => {
        if (a instanceof CSSTransition && /color$|^fill$|^stroke$/.test(a.transitionProperty) && Number(a.effect?.getComputedTiming().duration) <= 120) return [];
        const props = a instanceof CSSTransition ? [a.transitionProperty] : (a.effect as KeyframeEffect).getKeyframes().flatMap((k) => Object.keys(k));
        return props.filter((p) => !["offset", "easing", "composite", "computedOffset", "display", "overlay"].includes(p));
      }),
    ),
  ]);
}

/** Before the page's scripts: note every Element.animate call (script-driven motion: the list FLIP, the page transition). */
function recordAnimateCalls() {
  const calls: { target: string; props: string[] }[] = [];
  (window as unknown as { cvAnimated: typeof calls }).cvAnimated = calls;
  const original = Element.prototype.animate;
  Element.prototype.animate = function (keyframes, options) {
    const frames = (Array.isArray(keyframes) ? keyframes : keyframes ? [keyframes] : []) as Keyframe[];
    calls.push({ target: (this as HTMLElement).dataset?.flip ?? (this.id || this.tagName), props: [...new Set(frames.flatMap((k) => Object.keys(k)))].filter((k) => !["offset", "easing", "composite"].includes(k)) });
    return original.call(this, keyframes, options);
  };
}
const animateCalls = (page: Page) => page.evaluate(() => (window as unknown as { cvAnimated: { target: string; props: string[] }[] }).cvAnimated);

const SCREENS: [string, string, boolean?][] = [
  ["Home", "/home"],
  ["the workspace", "/workspace"],
  ["Usage", "/settings?section=usage"],
  ["the admin panel", "/admin?feedback=fb_a1c2e3", true],
  ["a scan overview", "/repo/repo_docs"],
  ["the final report", "/reports/repo_docs"],
  ["the sign-in page", "/login"],
  ["the 404 page", "/this/does/not-exist"],
];
for (const [name, path, admin] of SCREENS)
  test(`${name}: what moves as it opens moves by transform and opacity only`, async ({ page }) => {
    if (path === "/login") await page.goto(path);
    else await gotoSignedIn(page, path, admin ? { admin: true } : {});
    await page.locator("main").first().waitFor();
    await page.waitForTimeout(60); // the entries have started
    const props = await allAnimatedProperties(page);
    expect(onlyTransformAndOpacity(props), props.join(", ")).toEqual([]);
  });

test("numbers roll to their value by transform: each digit is a column moved into place", async ({ page }) => {
  await home(page);
  const digit = page.getByRole("region", { name: "Summary" }).locator(".roll-digit").first();
  await expect(digit).toBeAttached();
  const roll = await digit.evaluate((el) => {
    const s = getComputedStyle(el, "::before");
    return { property: s.transitionProperty, duration: s.transitionDuration, d: Number(getComputedStyle(el).getPropertyValue("--d")) };
  });
  expect(roll.property).toBe("transform");
  expect(roll.duration).toBe("0.36s");
  await expect.poll(() => digit.evaluate((el) => new DOMMatrix(getComputedStyle(el, "::before").transform).m42)).toBeLessThanOrEqual(0); // settled on its digit
});

test("the admin list's rows slide to their new place when it changes (FLIP, transform and opacity only)", async ({ page }) => {
  await page.addInitScript(recordAnimateCalls);
  await gotoSignedIn(page, "/admin", { admin: true });
  const list = page.getByRole("region", { name: "Feedback list" }).getByRole("listitem");
  await expect(list.first()).toBeVisible();
  expect((await animateCalls(page)).filter((c) => c.target.startsWith("fb_"))).toEqual([]); // nothing on the first paint
  await page.getByLabel("Status").selectOption("in_review"); // keeps the third row, which moves to the top
  await expect.poll(async () => (await animateCalls(page)).filter((c) => c.target.startsWith("fb_")).length).toBeGreaterThan(0);
  const props = (await animateCalls(page)).filter((c) => c.target.startsWith("fb_")).flatMap((c) => c.props);
  expect(onlyTransformAndOpacity(props), props.join(", ")).toEqual([]);
});

test("a page reached by navigation fades in with a small rise, by transform and opacity", async ({ page }) => {
  await page.addInitScript(recordAnimateCalls);
  await home(page);
  expect((await animateCalls(page)).filter((c) => c.target === "main")).toEqual([]); // not on the first paint
  await page.getByRole("link", { name: "History" }).first().click();
  await expect(page.getByRole("heading", { level: 1, name: "History" })).toBeVisible();
  const page_ = (await animateCalls(page)).filter((c) => c.target === "main");
  expect(page_.length).toBe(1);
  expect(page_[0].props.sort()).toEqual(["opacity", "transform"]);
});

test("with reduced motion nothing runs: not the entries, the numbers, the rings, the page or the list", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(recordAnimateCalls);
  for (const [path, admin] of [["/home"], ["/settings?section=usage"], ["/admin", true], ["/repo/repo_docs"]] as [string, boolean?][]) {
    await gotoSignedIn(page, path, admin ? { admin: true } : {});
    await page.locator("main").first().waitFor();
    const running = await page.evaluate(() =>
      document
        .getAnimations()
        .filter((a) => a.playState === "running" && Number(a.effect?.getComputedTiming().duration ?? 0) > 1)
        .map((a) => (a instanceof CSSAnimation ? a.animationName : a instanceof CSSTransition ? a.transitionProperty : "script")),
    );
    expect(running, path).toEqual([]);
  }
  await page.getByRole("link", { name: "History" }).first().click();
  await expect(page.getByRole("heading", { level: 1, name: "History" })).toBeVisible();
  expect((await animateCalls(page)).filter((c) => c.target === "main")).toEqual([]);
});

test("a skeleton's shimmer that is out of view is paused", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 420 });
  await gotoSignedIn(page, "/home?state=loading");
  const last = page.locator(".animate-shimmer").last();
  await expect(last).toBeAttached();
  await expect.poll(() => last.evaluate((el) => getComputedStyle(el).animationPlayState)).toBe("paused");
});
