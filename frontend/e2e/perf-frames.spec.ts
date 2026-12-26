import { writeFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, gotoSignedIn, setGlassLevel, test } from "./fixtures";

// Frame time and long tasks per screen and Glass level, the method docs/glass.md records: headless Chrome, 4x CPU throttling,
// 1440 x 700, dark theme, 240 frames of scrolling the screen's main scroller (requestAnimationFrame timestamps, a long-task
// observer), median of three runs. Opt in, on a production build, and write the numbers to a file:
//
//   CV_PERF=1 CV_PERF_OUT=perf.json npx playwright test -c playwright.prod.config.ts e2e/perf-frames.spec.ts

type Screen = { name: string; path: string; admin?: boolean; ready: (p: Page) => Promise<void>; root: string };

const SCREENS: Screen[] = [
  { name: "home", path: "/home", root: "main", ready: async (p) => void (await expect(p.getByRole("heading", { level: 1, name: /Good (morning|afternoon|evening)/ })).toBeVisible()) },
  { name: "workspace", path: "/workspace", root: "main", ready: async (p) => void (await expect(p.locator(".monaco-editor .view-lines").first()).toBeVisible()) },
  { name: "findings", path: "/workspace", root: '[aria-label="AI review"]', ready: async (p) => void (await expect(p.locator("[data-finding]").first()).toBeVisible()) },
  { name: "history", path: "/history?repo=repo_docs", root: "main", ready: async (p) => void (await expect(p.getByRole("heading", { level: 1, name: "History" })).toBeVisible()) },
  { name: "reports", path: "/reports/repo_docs", root: "main", ready: async (p) => void (await expect(p.getByRole("heading", { level: 1, name: "northwind-labs/docs-portal" })).toBeVisible()) },
  { name: "usage", path: "/settings?section=usage", root: "main", ready: async (p) => void (await expect(p.getByRole("heading", { level: 2, name: "Usage and limits" })).toBeVisible()) },
  { name: "admin", path: "/admin?feedback=fb_a1c2e3", admin: true, root: "main", ready: async (p) => void (await expect(p.getByRole("region", { name: "Report fb_a1c2e3" })).toBeVisible()) },
];
const LEVELS = [0, 40, 100];
const RUNS = 3;
const FRAMES = 240;

/** In the page: scroll the largest scroller under `root` a little every frame for `frames` frames; mean frame time and long tasks. */
async function measure(page: Page, root: string, frames: number) {
  return page.evaluate(
    async ({ root, frames }) => {
      const base = document.querySelector(root) ?? document.body;
      const scrollers = [base, ...base.querySelectorAll("*")].filter((el) => {
        const s = getComputedStyle(el);
        return /(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 40;
      });
      const scroller = scrollers.sort((a, b) => b.clientHeight - a.clientHeight)[0] ?? null;
      let longTasks = 0;
      const observer = new PerformanceObserver((list) => (longTasks += list.getEntries().length));
      try {
        observer.observe({ type: "longtask" });
      } catch {}
      const stamps: number[] = [];
      let direction = 1;
      await new Promise<void>((done) => {
        const step = (t: number) => {
          stamps.push(t);
          if (scroller) {
            const max = scroller.scrollHeight - scroller.clientHeight;
            if (scroller.scrollTop >= max - 1) direction = -1;
            else if (scroller.scrollTop <= 0) direction = 1;
            scroller.scrollTop += direction * 24;
          }
          if (stamps.length < frames) requestAnimationFrame(step);
          else done();
        };
        requestAnimationFrame(step);
      });
      observer.disconnect();
      return { mean: (stamps[stamps.length - 1] - stamps[0]) / (stamps.length - 1), longTasks, scrolled: !!scroller };
    },
    { root, frames },
  );
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

test("frame time and long tasks per screen and Glass level (writes CV_PERF_OUT)", async ({ browser }) => {
  test.skip(!process.env.CV_PERF, "opt-in: CV_PERF=1");
  test.setTimeout(60 * 60_000);
  const rows: { screen: string; glass: number; mean: number; longTasks: number; scrolled: boolean }[] = [];
  const { baseURL } = test.info().project.use;
  for (const screen of SCREENS)
    for (const glass of LEVELS) {
      const runs: { mean: number; longTasks: number; scrolled: boolean }[] = [];
      for (let run = 0; run < RUNS; run++) {
        const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 700 } });
        await context.addInitScript(() => localStorage.setItem("cv-theme", "dark"));
        await context.addInitScript(setGlassLevel, String(glass));
        const page = await context.newPage();
        await gotoSignedIn(page, screen.path, screen.admin ? { admin: true } : {});
        await screen.ready(page);
        await page.waitForTimeout(1500); // first-paint motion and data settle
        const cdp = await context.newCDPSession(page);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
        runs.push(await measure(page, screen.root, FRAMES));
        await context.close();
      }
      rows.push({ screen: screen.name, glass, mean: Math.round(median(runs.map((r) => r.mean)) * 100) / 100, longTasks: median(runs.map((r) => r.longTasks)), scrolled: runs.every((r) => r.scrolled) });
    }
  if (process.env.CV_PERF_OUT) writeFileSync(process.env.CV_PERF_OUT, JSON.stringify(rows, null, 2));
  console.log(JSON.stringify(rows));
});
