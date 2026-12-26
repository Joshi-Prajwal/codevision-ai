import AxeBuilder from "@axe-core/playwright";
import { test, expect, gotoSignedIn, horizontalOverflow } from "./fixtures";
import type { Page } from "@playwright/test";

// Increase contrast (prefers-contrast: more): every glass surface is solid whatever the Glass effect setting, the backdrop
// glows are gone, the borders that identify controls reach 3:1 on every surface, the focus ring is 3 px, and the main
// screens pass axe in both themes.

async function moreContrast(page: Page, theme: "dark" | "light") {
  await page.emulateMedia({ contrast: "more", reducedMotion: "reduce" });
  await page.addInitScript((t) => {
    localStorage.setItem("cv-theme", t);
    // The person chose the strongest glass: Increase contrast still wins.
    const saved = JSON.parse(localStorage.getItem("cv-settings") ?? "{}");
    localStorage.setItem("cv-settings", JSON.stringify({ version: 0, ...saved, state: { ...saved.state, "workbench.glassEffect": 100 } }));
    localStorage.setItem("cv-glass-touched", "1");
  }, theme);
}

/** Contrast of a token against each solid surface, computed in the page from the live custom properties. */
function ratios(page: Page, token: string) {
  return page.evaluate((token) => {
    const css = getComputedStyle(document.documentElement);
    const rgb = (v: string) => {
      const probe = document.createElement("i");
      probe.style.color = v;
      document.body.append(probe);
      const m = getComputedStyle(probe).color.match(/[\d.]+/g)!.map(Number);
      probe.remove();
      return m.slice(0, 3);
    };
    const lum = (c: number[]) => c.map((x) => ((x /= 255) <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)).reduce((a, x, i) => a + x * [0.2126, 0.7152, 0.0722][i], 0);
    const ratio = (a: number[], b: number[]) => {
      const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };
    const fg = rgb(css.getPropertyValue(token));
    return Object.fromEntries(["--bg", "--surface", "--elevated", "--grouped", "--sunken", "--hover"].map((s) => [s, ratio(fg, rgb(css.getPropertyValue(s)))]));
  }, token);
}

for (const theme of ["dark", "light"] as const) {
  test(`every surface is solid and borders reach 3:1 (${theme})`, async ({ page }) => {
    await moreContrast(page, theme);
    await gotoSignedIn(page, "/settings?section=appearance");
    await expect(page.getByText("Increase contrast is on, so every surface is solid.")).toBeVisible();
    const state = await page.evaluate(() => {
      const root = document.documentElement;
      const solid = (el: Element | null) => {
        if (!el) return null;
        const cs = getComputedStyle(el);
        return { filter: cs.backdropFilter, background: cs.backgroundColor };
      };
      return {
        level: root.style.getPropertyValue("--glass-level"),
        off: root.dataset.glass === "off",
        backdrop: getComputedStyle(document.body, "::before").display,
        bar: solid(document.querySelector("header.glass-base")),
        popover: solid(document.querySelector("[aria-label='Glass preview'] .glass-popover")),
        focusWidth: getComputedStyle(root).getPropertyValue("--focus-width").trim(),
      };
    });
    expect(state.level).toBe("0");
    expect(state.off).toBe(true);
    expect(state.backdrop).toBe("none");
    expect(state.focusWidth).toBe("3px");
    for (const s of [state.bar, state.popover]) {
      expect(s).not.toBeNull();
      expect(s!.filter).toBe("none");
      expect(s!.background, "an opaque fill").not.toMatch(/rgba|\/ 0\.|color\(srgb [\d. ]+ \/ 0\./);
    }
    for (const token of ["--border", "--border-strong"])
      for (const [surface, r] of Object.entries(await ratios(page, token))) expect(r, `${token} on ${surface}`).toBeGreaterThanOrEqual(3);
    for (const token of ["--text-muted", "--text-dim"])
      for (const [surface, r] of Object.entries(await ratios(page, token))) expect(r, `${token} on ${surface}`).toBeGreaterThanOrEqual(4.5);
  });

  test(`the main screens pass axe with Increase contrast at 1440 and 390 px (${theme})`, async ({ page }) => {
    await moreContrast(page, theme);
    for (const [path, ready] of [
      ["/home", (p: Page) => expect(p.getByRole("heading", { level: 1 })).toBeVisible()],
      ["/workspace", (p: Page) => expect(p.locator(".monaco-editor").first()).toBeVisible()],
      ["/security/repo_docs", (p: Page) => expect(p.getByRole("heading", { level: 1, name: "Security Report" })).toBeVisible()],
      ["/settings", (p: Page) => expect(p.locator("#gh-branch")).toBeAttached()], // the GitHub section loads last
    ] as const) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await gotoSignedIn(page, path);
      await ready(page);
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
        expect(await horizontalOverflow(page)).toBe(0);
        // axe counts a label scrolled out of its container as hidden (and then flags the field it names), so it reads the
        // page in a viewport tall enough to show everything; the width is what decides the layout.
        await page.setViewportSize({ width, height: 3000 });
        const { violations } = await new AxeBuilder({ page }).exclude(".monaco-editor").exclude(".xterm").analyze();
        const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
        expect(bad, `${path} at ${width}px\n${bad.join("\n")}`).toEqual([]);
      }
    }
  });
}
