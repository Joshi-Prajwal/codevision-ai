import type { Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { test, expect, gotoSignedIn, horizontalOverflow, MOD } from "./fixtures";

// The top bar's layout controls in the workspace: the primary sidebar, bottom panel and secondary panel toggles, Customize
// layout (sides, maximise the bottom panel, presets, reset), saved per account and restored after a reload; one menu at
// phone width; the shortcut; axe in both themes.

const width = async (page: Page, id: string) => (await page.getByTestId(id).boundingBox())?.width ?? 0;
const height = async (page: Page, id: string) => (await page.getByTestId(id).boundingBox())?.height ?? 0;
const left = async (page: Page, id: string) => (await page.getByTestId(id).boundingBox())?.x ?? 0;
const layout = (page: Page) => page.getByRole("group", { name: "Layout" });
async function openWorkspace(page: Page) {
  await gotoSignedIn(page, "/workspace", {}, { freshLayout: true }); // a new account's layout
  await expect(page.getByRole("tab", { name: /^Terminal/ })).toBeAttached();
  await expect(layout(page)).toBeVisible();
}
async function customize(page: Page, item: string, nth = 0) {
  await page.getByRole("button", { name: "Customize layout" }).click();
  await page.getByRole("menu", { name: "Customize layout" }).getByRole(/On the/.test(item) || item === "Maximise bottom panel" ? "menuitemradio" : "menuitem", { name: item }).nth(nth).click();
}

test("a new account gets the default layout: sidebar and secondary panel open, bottom panel closed", async ({ page }) => {
  await openWorkspace(page);
  await expect(layout(page).getByRole("button", { name: "Toggle primary sidebar" })).toHaveAttribute("aria-pressed", "true");
  await expect(layout(page).getByRole("button", { name: "Toggle secondary panel" })).toHaveAttribute("aria-pressed", "true");
  await expect(layout(page).getByRole("button", { name: "Toggle bottom panel" })).toHaveAttribute("aria-pressed", "false");
  expect(await width(page, "sidebar")).toBeGreaterThan(100);
  expect(await width(page, "ai")).toBeGreaterThan(100);
  expect(await height(page, "bottom")).toBeLessThan(2);
});

test("the toggles open and close each panel, and a reload restores the layout", async ({ page }) => {
  await openWorkspace(page);
  await layout(page).getByRole("button", { name: "Toggle bottom panel" }).click();
  await layout(page).getByRole("button", { name: "Toggle primary sidebar" }).click();
  await expect.poll(() => height(page, "bottom")).toBeGreaterThan(100);
  await expect.poll(() => width(page, "sidebar")).toBeLessThan(2);
  await expect(layout(page).getByRole("button", { name: "Toggle bottom panel" })).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(layout(page)).toBeVisible();
  await expect.poll(() => height(page, "bottom")).toBeGreaterThan(100);
  await expect.poll(() => width(page, "sidebar")).toBeLessThan(2);
  await expect(layout(page).getByRole("button", { name: "Toggle primary sidebar" })).toHaveAttribute("aria-pressed", "false");
});

test("Customize layout swaps the sides, and the choice survives a reload", async ({ page }) => {
  await openWorkspace(page);
  expect(await left(page, "ai")).toBeGreaterThan(await left(page, "main"));
  await customize(page, "On the left", 0); // the secondary panel
  await expect.poll(async () => (await left(page, "ai")) < (await left(page, "main"))).toBe(true);
  await customize(page, "On the right", 1); // the primary sidebar
  await expect.poll(async () => (await left(page, "sidebar")) > (await left(page, "main"))).toBe(true);
  await page.reload();
  await expect(layout(page)).toBeVisible();
  await expect.poll(async () => (await left(page, "ai")) < (await left(page, "main")) && (await left(page, "sidebar")) > (await left(page, "main"))).toBe(true);
  // Reset layout puts both sides and every panel back.
  await customize(page, "Reset layout");
  await expect.poll(async () => (await left(page, "ai")) > (await left(page, "main")) && (await left(page, "sidebar")) < (await left(page, "main"))).toBe(true);
});

test("presets: Focus on code shows only the editor, Review shows findings and the bottom panel, Default restores", async ({ page }) => {
  await openWorkspace(page);
  await customize(page, "Focus on code");
  await expect.poll(async () => [await width(page, "sidebar"), await width(page, "ai"), await height(page, "bottom")].every((n) => n < 2)).toBe(true);
  await customize(page, "Review");
  await expect.poll(() => width(page, "ai")).toBeGreaterThan(100);
  await expect.poll(() => height(page, "bottom")).toBeGreaterThan(100);
  expect(await width(page, "sidebar")).toBeLessThan(2);
  await expect(page.getByRole("tab", { name: /^Findings/ })).toHaveAttribute("aria-selected", "true");
  await customize(page, "Default");
  await expect.poll(() => width(page, "sidebar")).toBeGreaterThan(100);
  await expect.poll(() => height(page, "bottom")).toBeLessThan(2);
});

test("maximising the bottom panel gives it the editor's height, and un-maximising gives it back", async ({ page }) => {
  await openWorkspace(page);
  await customize(page, "Maximise bottom panel");
  await expect.poll(() => height(page, "main")).toBeLessThan(2);
  await expect.poll(() => height(page, "bottom")).toBeGreaterThan(300);
  await expect(page.getByTestId("main")).toHaveAttribute("inert", "");
  await customize(page, "Maximise bottom panel");
  await expect.poll(() => height(page, "main")).toBeGreaterThan(100);
  expect(await height(page, "bottom")).toBeGreaterThan(100); // still open
});

const saved = (page: Page, key: string) => page.evaluate((k) => JSON.parse(localStorage.getItem("cv-settings") ?? "{}").state?.[k], key);

test("the saved layout survives start-up: nothing the app or the panel library does while loading is saved over it", async ({ page }) => {
  // (A production build starts the panel library before the saved layout is applied: it collapsed the bottom panel and that was saved
  // as the person's choice, so the bottom panel opened closed on every load. npm run test:e2e:prod runs this on that build.)
  await gotoSignedIn(page, "/workspace"); // the fixture saves the bottom panel open
  await expect.poll(() => height(page, "bottom")).toBeGreaterThan(100);
  await page.waitForTimeout(1500);
  expect(await saved(page, "workbench.layout.panelVisible")).toBe(true);
  await page.reload();
  await expect.poll(() => height(page, "bottom")).toBeGreaterThan(100);
  expect(await saved(page, "workbench.layout.panelVisible")).toBe(true);
});

test("a toggle is saved as the layout; the app opening a panel for you is not", async ({ page }) => {
  await gotoSignedIn(page, "/workspace", {}, { freshLayout: true });
  await page.evaluate(() => {
    const now = JSON.parse(localStorage.getItem("cv-settings") ?? "{}");
    localStorage.setItem("cv-settings", JSON.stringify({ ...now, state: { ...now.state, "workbench.layout.secondaryVisible": false } }));
  });
  await page.reload();
  await expect.poll(() => width(page, "ai")).toBeLessThan(2); // the saved layout: no secondary panel
  // The status bar opens the assistant (the app, not a layout choice): it opens, and the saved layout stays as it was.
  await page.getByRole("contentinfo").getByRole("button", { name: /Click to open the assistant/ }).click();
  await expect.poll(() => width(page, "ai")).toBeGreaterThan(100);
  expect(await saved(page, "workbench.layout.secondaryVisible")).toBe(false);
  await page.reload();
  await expect.poll(() => width(page, "ai")).toBeLessThan(2);
  // The top bar's toggle is the person's choice: saved, and restored.
  await layout(page).getByRole("button", { name: "Toggle secondary panel" }).click();
  await expect.poll(() => saved(page, "workbench.layout.secondaryVisible")).toBe(true);
  await page.reload();
  await expect.poll(() => width(page, "ai")).toBeGreaterThan(100);
});

test("the shortcut opens Customize layout, and the menu works by keyboard", async ({ page }) => {
  await openWorkspace(page);
  await page.locator("main").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD}+Alt+KeyL`);
  const menu = page.getByRole("menu", { name: "Customize layout" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitemradio").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(page.getByRole("button", { name: "Customize layout" })).toBeFocused();
});

test("at 390 px the toggles fold into one Layout menu, with no horizontal scroll", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoSignedIn(page, "/workspace", {}, { freshLayout: true });
  await expect(layout(page)).toBeHidden();
  await page.getByRole("button", { name: "Layout", exact: true }).click();
  const menu = page.getByRole("menu", { name: "Layout" });
  for (const item of ["Primary sidebar", "Bottom panel", "Secondary panel", "Maximise bottom panel", "Focus on code", "Reset layout"]) await expect(menu.getByRole(/^(Primary|Bottom|Secondary|Maximise)/.test(item) ? "menuitemradio" : "menuitem", { name: new RegExp(`^${item}`) })).toBeVisible();
  await menu.getByRole("menuitemradio", { name: /^Bottom panel/ }).click();
  await expect.poll(() => height(page, "bottom")).toBeGreaterThan(100);
  expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
});

test("at 390 px the folded Layout menu stays inside the window", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoSignedIn(page, "/workspace", {}, { freshLayout: true });
  await page.getByRole("button", { name: "Layout", exact: true }).click();
  const box = await page.getByRole("menu", { name: "Layout" }).boundingBox();
  expect(box!.x, "cut off on the left").toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width, "cut off on the right").toBeLessThanOrEqual(390);
});

test("at 390 px no painted frame has the folded Layout menu cut off, while the bar around its trigger settles", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoSignedIn(page, "/workspace", {}, { freshLayout: true });
  await expect(page.getByRole("button", { name: "Layout" })).toBeVisible(); // the page.evaluate below reads the DOM once: the app must be up
  // About a quarter of a second after the menu opens the bar reflows and moves its trigger. The menu has to follow before that frame is
  // painted, so its edges are read once per animation frame, after the menu's own placement ran, from the click until it settled. (Reading
  // them from outside, between two frames, shows a position that was never painted: that is not what this asserts.)
  const edges = await page.evaluate(
    () =>
      new Promise<{ left: number; right: number }[]>((resolve) => {
        const seen: { left: number; right: number }[] = [];
        const frame = () => {
          const m = document.querySelector('[role="menu"][aria-label="Layout"]');
          if (m) {
            const r = m.getBoundingClientRect();
            seen.push({ left: r.left, right: r.right });
          }
          if (seen.length < 40) requestAnimationFrame(frame);
          else resolve(seen);
        };
        (document.querySelector('button[aria-label="Layout"]') as HTMLElement).click();
        requestAnimationFrame(frame);
      }),
  );
  expect(edges.length).toBe(40);
  expect(Math.min(...edges.map((e) => e.left)), "cut off on the left in a painted frame").toBeGreaterThanOrEqual(0);
  expect(Math.max(...edges.map((e) => e.right)), "cut off on the right in a painted frame").toBeLessThanOrEqual(390);
});

test("at 390 px the folded Layout menu stays inside the window when its content grows after it opened", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoSignedIn(page, "/workspace", {}, { freshLayout: true });
  await page.getByRole("button", { name: "Layout", exact: true }).click();
  const menu = page.getByRole("menu", { name: "Layout" });
  await expect(menu).toBeVisible();
  // What the shortcut hints do when the keybindings arrive a moment after the menu opened: the menu gets wider while it is open.
  await menu.evaluate((el) => {
    const wide = document.createElement("div");
    wide.style.minWidth = "340px";
    el.appendChild(wide);
  });
  await expect.poll(async () => (await menu.boundingBox())!.x, { message: "cut off on the left" }).toBeGreaterThanOrEqual(0);
  const box = (await menu.boundingBox())!;
  expect(box.x + box.width, "cut off on the right").toBeLessThanOrEqual(390);
});

test("at 390 px the folded Layout menu stays inside the window when its trigger moves after it opened", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoSignedIn(page, "/workspace", {}, { freshLayout: true });
  await page.getByRole("button", { name: "Layout", exact: true }).click();
  const menu = page.getByRole("menu", { name: "Layout" });
  await expect(menu).toBeVisible();
  const open = (await menu.boundingBox())!.x;
  expect(open).toBeGreaterThanOrEqual(0);
  // The bar around the trigger reflowing (a label getting longer, the keybindings arriving) moves the trigger and the open menu with it.
  await menu.evaluate((el) => {
    el.parentElement!.style.translate = "-120px 0";
  });
  await expect.poll(async () => (await menu.boundingBox())!.x, { message: "cut off on the left" }).toBeGreaterThanOrEqual(0);
});

for (const theme of ["dark", "light"] as const) {
  for (const more of [false, true]) {
    test(`the layout controls pass axe (${theme}${more ? ", Increase contrast" : ""})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce", ...(more ? { contrast: "more" as const } : {}) });
      await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
      await openWorkspace(page);
      await page.getByRole("button", { name: "Customize layout" }).click();
      for (const w of [1440, 390]) {
        await page.setViewportSize({ width: w, height: w < 500 ? 844 : 900 });
        if (w < 500) await page.getByRole("button", { name: "Layout", exact: true }).click();
        await page.waitForTimeout(300);
        const { violations } = await new AxeBuilder({ page }).include("header").analyze();
        const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
        expect(bad, bad.join("\n")).toEqual([]);
        expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
      }
    });
  }
}

test("a skeleton's screen-reader label, below the closed bottom panel, does not make the page scroll", async ({ page }) => {
  await gotoSignedIn(page, "/workspace?state=loading", {}, { freshLayout: true });
  await expect(layout(page)).toBeVisible();
  await expect(page.locator("[role=status][aria-busy=true] > .sr-only").first()).toBeAttached(); // the findings skeleton's label
  // A screen-reader-only label (absolute) that sits outside its clipped panel extends the page: it could scroll, by the label's distance.
  const extra = await page.evaluate(() => document.scrollingElement!.scrollHeight - document.scrollingElement!.clientHeight);
  expect(extra).toBeLessThanOrEqual(0);
});
