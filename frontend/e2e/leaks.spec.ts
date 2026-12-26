import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn } from "./fixtures";

// Navigating around the app must not accumulate intervals, global listeners, Monaco
// editors or xterm terminals. Counts are compared after one lap and after many laps.

declare global {
  interface Window {
    __leak: { intervals: Map<number, string>; listeners: Map<string, number> };
  }
}

async function instrument(page: Page) {
  await page.addInitScript(() => {
    const intervals = new Map<number, string>();
    const listeners = new Map<string, number>();
    const si = window.setInterval.bind(window);
    const ci = window.clearInterval.bind(window);
    window.setInterval = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
      const id = si(fn, ms, ...args);
      intervals.set(id, `${ms}ms ${(new Error().stack ?? "").split("\n").slice(2, 4).join(" < ").replace(/\s+/g, " ")}`);
      return id;
    }) as typeof window.setInterval;
    window.clearInterval = ((id?: number) => {
      if (id !== undefined) intervals.delete(id);
      ci(id);
    }) as typeof window.clearInterval;
    // Global (window/document) listeners: count adds minus removes per type.
    const add = EventTarget.prototype.addEventListener;
    const remove = EventTarget.prototype.removeEventListener;
    const seen = new WeakMap<object, Set<string>>();
    const key = (t: EventTarget, type: string, opts?: boolean | AddEventListenerOptions) =>
      `${t === window ? "window" : "document"}:${type}:${typeof opts === "boolean" ? opts : !!opts?.capture}`;
    EventTarget.prototype.addEventListener = function (type: string, fn: EventListenerOrEventListenerObject | null, opts?: boolean | AddEventListenerOptions) {
      if ((this === window || this === document) && fn) {
        const k = key(this, type, opts);
        const s = seen.get(fn) ?? new Set();
        if (!s.has(k) && !(typeof opts === "object" && opts.once)) {
          s.add(k);
          seen.set(fn, s);
          listeners.set(k, (listeners.get(k) ?? 0) + 1);
        }
      }
      return add.call(this, type, fn, opts);
    };
    EventTarget.prototype.removeEventListener = function (type: string, fn: EventListenerOrEventListenerObject | null, opts?: boolean | EventListenerOptions) {
      if ((this === window || this === document) && fn) {
        const k = key(this, type, opts);
        const s = seen.get(fn);
        if (s?.delete(k)) listeners.set(k, (listeners.get(k) ?? 1) - 1);
      }
      return remove.call(this, type, fn, opts);
    };
    window.__leak = { intervals, listeners };
  });
}

const snapshot = (page: Page) =>
  page.evaluate(() => ({
    intervals: window.__leak.intervals.size,
    stacks: [...window.__leak.intervals.values()],
    listeners: Object.fromEntries([...window.__leak.listeners].filter(([, n]) => n > 0)),
    monaco: document.querySelectorAll(".monaco-editor").length,
    xterm: document.querySelectorAll(".xterm").length,
  }));

async function lap(page: Page) {
  await page.getByRole("button", { name: "Repositories" }).click();
  await page.waitForURL(/\/workspace$/);
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
  await page.getByRole("tab", { name: /^Terminal/ }).click();
  await expect(page.locator(".xterm")).toBeVisible();
  for (const [label, heading] of [
    ["Security", "Security Center"],
    ["History", "History"],
    ["Settings", "Settings"],
  ] as const) {
    await page.getByRole("link", { name: label, exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
  }
  await page.getByRole("link", { name: "Dashboard", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Scan queue" })).toBeVisible();
  await page.waitForTimeout(300);
}

test("50 client-side navigations leak no intervals, listeners, editors or terminals", async ({ page }) => {
  test.setTimeout(300_000);
  await instrument(page);
  await gotoSignedIn(page, "/home");
  await expect(page.getByRole("heading", { name: "Scan queue" })).toBeVisible();

  // Under load, unmounting and a page's own short loading timers can lag the navigation: wait for the dashboard to settle
  // (polling, never a longer fixed sleep). A real leak never settles, so it still fails.
  const settled = async () => {
    await expect.poll(async () => { const s = await snapshot(page); return s.monaco + s.xterm; }, { message: "Monaco editors or xterm terminals left mounted on the dashboard", timeout: 15_000 }).toBe(0);
    return snapshot(page);
  };

  await lap(page);
  const first = await settled();

  for (let i = 0; i < 9; i++) await lap(page);
  await settled();

  await expect.poll(async () => (await snapshot(page)).intervals, { message: `intervals grew beyond the first lap's: ${JSON.stringify(first.stacks)}`, timeout: 15_000 }).toBeLessThanOrEqual(first.intervals);
  const grownListeners = async () => Object.entries((await snapshot(page)).listeners).filter(([k, n]) => n > ((first.listeners as Record<string, number>)[k] ?? 0));
  await expect.poll(grownListeners, { message: `global listeners grew (first lap: ${JSON.stringify(first.listeners)})`, timeout: 15_000 }).toEqual([]);
});

test("leaving the workspace mid-validation stops its timers", async ({ page }) => {
  await instrument(page);
  await gotoSignedIn(page, "/workspace/fix/f_bill_sqli");
  const validate = page.getByRole("button", { name: "Validate", exact: true });
  await expect(validate).toBeEnabled();
  // Baseline: fix screen → dashboard without validating.
  await page.getByRole("link", { name: "Dashboard", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Scan queue" })).toBeVisible();
  await page.waitForTimeout(1000);
  const baseline = await snapshot(page);
  // Same trip with a validation run in flight.
  await page.goBack();
  await expect(validate).toBeEnabled();
  await validate.click();
  await expect(page.getByRole("dialog", { name: "Validation" }).getByText(/running/)).toBeVisible();
  await page.keyboard.press("Escape"); // the drawer is modal; close it, the run continues
  await page.getByRole("link", { name: "Dashboard", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Scan queue" })).toBeVisible();
  // Longer than a full validation run: its first step starts after 350 ms and the sample steps play 900 + 2200 + 1400 + 4200 + 2000 + 1200 ms
  // (src/services/api.ts, getValidationPlan), 12.25 s in all. (A bare 12 s was shorter than that: the dev server's slower navigation hid it.)
  await page.waitForTimeout(350 + 900 + 2200 + 1400 + 4200 + 2000 + 1200 + 1500);
  const after = await snapshot(page);
  // App timers only: Monaco lazily creates long-lived internal timers (per page, not per editor). It is served from
  // /monaco/ (scripts/copy-monaco.mjs) or, in older builds, from the monaco-editor package.
  const app = (stacks: string[]) => stacks.filter((st) => !/monaco-editor@|\/monaco\/vs\//.test(st));
  expect(app(after.stacks), `baseline ${JSON.stringify(baseline.stacks)}`).toEqual(app(baseline.stacks));
});
