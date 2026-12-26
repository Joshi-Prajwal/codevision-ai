import { test, expect, gotoSignedIn } from "./fixtures";

// With reduced motion, a viewport change is laid out at the new size at once. The reduced-motion rules used to give every
// element a 0.01 ms transition of every property (transition-property defaults to "all"), so after the viewport shrank the
// padding, gap, height and border widths were still on their old, wider values for a frame or two: Settings, Analysis was
// 9 px too wide at 390 px for those frames and then settled. Measured on every frame, not once after a wait.

/** From the page's resize event on: horizontal overflow of the page and of main, the width it was measured at, and the layout transitions still running, on that moment and each of the next `frames` frames. */
const watchResize = (frames: number) =>
  new Promise<{ overflow: number[]; widths: number[]; running: string[] }>((resolve) => {
    const overflow: number[] = [];
    const widths: number[] = [];
    const running = new Set<string>();
    const layoutProperty = /^(padding|margin|border-.*-width$|.*gap$|width$|height$|min-|max-|flex|top$|left$|right$|bottom$)/;
    const tick = () => {
      const root = document.documentElement;
      const main = document.querySelector("main");
      overflow.push(Math.max(root.scrollWidth - root.clientWidth, main ? main.scrollWidth - main.clientWidth : 0));
      widths.push(window.innerWidth);
      for (const a of document.getAnimations()) if (a instanceof CSSTransition && layoutProperty.test(a.transitionProperty)) running.add(a.transitionProperty);
      if (overflow.length <= frames) requestAnimationFrame(tick);
      else resolve({ overflow, widths, running: [...running] });
    };
    window.addEventListener("resize", tick, { once: true });
  });

const MODELS = [["a local model that responds", "local"], ["a local model that doesn't respond", "local-down"], ["no local model", ""]] as const;

for (const theme of ["dark", "light"] as const) {
  for (const [label, mock] of MODELS) {
    for (const how of ["the OS preference", "the Reduce motion setting"] as const) {
      test(`Settings, Analysis at 390 px has no overflow on any frame after the viewport shrinks, with ${how}, ${theme}, ${label}`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: theme, reducedMotion: how === "the OS preference" ? "reduce" : "no-preference" });
        await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
        await page.setViewportSize({ width: 1440, height: 900 });
        await gotoSignedIn(page, `/settings?section=analysis${mock ? `&mock=${mock}` : ""}`);
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        if (how === "the Reduce motion setting") await page.evaluate(() => document.documentElement.setAttribute("data-reduce-motion", "true"));
        for (let cycle = 0; cycle < 3; cycle++) {
          await page.setViewportSize({ width: 1440, height: 3000 });
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
          const watching = page.evaluate(watchResize, 12);
          await page.setViewportSize({ width: 390, height: 844 });
          const { overflow, widths, running } = await watching;
          expect(widths, "every sample was taken at the new width").toEqual(widths.map(() => 390));
          expect(overflow, `frame by frame, cycle ${cycle}`).toEqual(overflow.map(() => 0));
          expect(running, "layout properties still transitioning").toEqual([]);
        }
      });
    }
  }
}
