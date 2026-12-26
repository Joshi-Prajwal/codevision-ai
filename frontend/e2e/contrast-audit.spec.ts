import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { setGlassLevel, test } from "./fixtures";
import { PAGES, open } from "./screens";
import { execFileSync } from "node:child_process";

// The colour-contrast audit: axe's color-contrast rule (WCAG 2 AA) on every main screen in both themes, on the mock-mode
// sample data, Monaco and the terminal excluded (third-party canvases). It rewrites docs/contrast-audit.md. Opt in:
//
//   CV_CONTRAST_AUDIT=1 npx playwright test e2e/contrast-audit.spec.ts
//
// Every screen is audited at three Glass effect levels (0, 40 and 100 %; CV_AUDIT_LEVELS="0,40,100" changes them): the
// Glass effect setting makes surfaces translucent, and the colours axe measures are the composited ones. A fourth pass
// emulates Increase contrast (prefers-contrast: more) with the setting at 100 %, which must still come out solid.

type Hit = { level: string; theme: string; screen: string; target: string; fg: string; bg: string; ratio: number };

const css = readFileSync(join(__dirname, "../src/app/globals.css"), "utf8");
/** The contrast model's table of solid colour roles (scripts/glass-contrast.mts is an ES module: it runs on its own). */
const solidTable = () =>
  execFileSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", join(__dirname, "../scripts/glass-contrast.mts"), "--table"], { encoding: "utf8" }).trim().split(/\r?\n\r?\n/)[1];
const LEVELS = (process.env.CV_AUDIT_LEVELS ?? "0,40,100").split(",").map(Number);
/** The audited modes: each Glass effect level, then Increase contrast with the setting at 100 %. */
const MODES = [...LEVELS.map((level) => ({ key: `${level} %`, level, more: false })), { key: "Increase contrast", level: 100, more: true }];

/** hex → the token names that hold it, per theme (dark = :root, light = :root[data-theme="light"] overrides). */
function tokens(theme: "dark" | "light"): Map<string, string[]> {
  const block = (selector: string) => css.slice(css.indexOf(selector), css.indexOf("}", css.indexOf(selector)));
  const vars = new Map<string, string>();
  for (const sel of theme === "dark" ? [":root {"] : [":root {", ':root[data-theme="light"] {']) {
    for (const [, name, hex] of block(sel).matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6})\b/gi)) vars.set(name, hex.toLowerCase());
  }
  const out = new Map<string, string[]>();
  for (const [name, hex] of vars) out.set(hex, [...(out.get(hex) ?? []), name]);
  return out;
}

const label = (hex: string, names: Map<string, string[]>) => {
  const found = (names.get(hex) ?? []).filter((n) => !n.startsWith("--lang-") && !n.startsWith("--syntax-"));
  return found.length ? found.slice(0, 2).map((n) => `\`${n}\``).join(" / ") : "";
};

test("colour-contrast audit (writes docs/contrast-audit.md)", async ({ browser }) => {
  test.skip(!process.env.CV_CONTRAST_AUDIT, "opt-in: CV_CONTRAST_AUDIT=1");
  test.setTimeout(45 * 60_000);
  const hits: Hit[] = [];
  const screens: string[] = [];
  // Elements axe could not decide (text over a translucent or blurred surface): counted, not hidden. scripts/glass-contrast.mts
  // covers them with its worst-case model.
  const review = new Map<string, number>();
  const reasons = new Map<string, number>(); // "level|reason" -> elements (axe's messageKey: bgOverlap, bgGradient, …)
  for (const { key: level, level: glass, more } of MODES) for (const theme of ["dark", "light"] as const) {
    for (const def of PAGES) {
      const { baseURL, viewport } = test.info().project.use;
      // A fresh session per screen (a signed-out screen stays signed out); reduced motion, so colours are measured after fades.
      const context = await browser.newContext({ baseURL, viewport, reducedMotion: "reduce", ...(more ? { contrast: "more" as const } : {}) });
      await context.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
      await context.addInitScript(setGlassLevel, String(glass));
      const page = await context.newPage();
      await open(page, def);
      await page.waitForTimeout(700); // entrance animations finish: contrast is measured on final colours
      if (!screens.includes(def.name)) screens.push(def.name);
      const { violations, incomplete } = await new AxeBuilder({ page }).exclude(".monaco-editor").exclude(".xterm").withRules(["color-contrast"]).analyze();
      review.set(`${level}|${theme}`, (review.get(`${level}|${theme}`) ?? 0) + incomplete.reduce((n, v) => n + v.nodes.length, 0));
      for (const n of incomplete.flatMap((v) => v.nodes)) {
        const why = ((n.any[0]?.data ?? {}) as { messageKey?: string }).messageKey ?? "other";
        reasons.set(`${level}|${why}`, (reasons.get(`${level}|${why}`) ?? 0) + 1);
      }
      for (const v of violations) {
        for (const n of v.nodes) {
          const d = (n.any[0]?.data ?? {}) as { fgColor?: string; bgColor?: string; contrastRatio?: number };
          hits.push({ level, theme, screen: def.name, target: n.target.join(" "), fg: (d.fgColor ?? "?").toLowerCase(), bg: (d.bgColor ?? "?").toLowerCase(), ratio: d.contrastRatio ?? 0 });
        }
      }
      await context.close();
    }
  }

  const names = { dark: tokens("dark"), light: tokens("light") };
  const byColour = new Map<string, { theme: string; fg: string; bg: string; ratio: number; n: number }>();
  for (const h of hits) {
    const key = `${h.theme}|${h.fg}|${h.bg}`;
    const row = byColour.get(key) ?? { theme: h.theme, fg: h.fg, bg: h.bg, ratio: h.ratio, n: 0 };
    row.n++;
    byColour.set(key, row);
  }
  const byScreen = new Map<string, number>();
  for (const h of hits) byScreen.set(`${h.level}|${h.theme}|${h.screen}`, (byScreen.get(`${h.level}|${h.theme}|${h.screen}`) ?? 0) + 1);
  const passing = (level: string, theme: string) => screens.filter((s) => !byScreen.has(`${level}|${theme}|${s}`));

  const lines = [
    "# Colour-contrast audit",
    "",
    "axe-core's `color-contrast` rule (WCAG 2 AA: 4.5:1 for normal text, 3:1 for large text) run on the main screens in the",
    "dark and the light theme, against the mock-mode sample data, with reduced motion (final colours, not mid-fade) and Monaco and",
    "the terminal excluded (third-party canvases).",
    "Generated by `frontend/e2e/contrast-audit.spec.ts` (`CV_CONTRAST_AUDIT=1 npx playwright test e2e/contrast-audit.spec.ts`).",
    "",
    "## Before and after",
    "",
    "| Round | Screens audited | Failing elements before | after |",
    "|---|---|---|---|",
    "| 1: `--text-dim` | 15 | 548 | 93 |",
    "| 2: status and severity text, selected rows | 20 (added: legal, Add repository dialog, command palette, assistant, toast) | 126 (the 93 plus 33 on the added screens) | see below |",
    "",
    "Round 1 changed `--text-dim` by the smallest step that keeps its hue and reaches 4.5:1 on the base surfaces:",
    "",
    "| Theme | `--text-dim` before | after | on `--bg` | on `--surface` | on `--elevated` |",
    "|---|---|---|---|---|---|",
    "| dark | #6c707a | #8a8e96 | 3.44 → 5.18 | 3.13 → 4.72 | 3.01 → 4.54 |",
    "| light | #8a909a | #6e727a | 3.00 → 4.51 | 3.21 → 4.83 | 3.21 → 4.83 |",
    "",
    "Round 2: almost every remaining failure was a status colour as text on its own tint (a badge or a tinted row, the colour",
    "at about 12 % over the surface). Each such text token was moved by the smallest lightness step, same hue and saturation,",
    "that reaches 4.5:1 on its tint and on the plain surfaces (darker in the light theme, lighter in the dark one). Solid",
    "fills keep their text readable: white on the darker light-theme accent and success, dark text on the lighter dark-theme accent.",
    "",
    "| Theme | Tokens | before | after | worst ratio before → after |",
    "|---|---|---|---|---|",
    "| light | `--success`, `--ev-validated` | #1a7f37 | #187733 | 4.17 → 4.63 |",
    "| light | `--accent` (and `--accent-strong` #1f5ad6 → #104cc2, its hover) | #2f6fed | #145ce9 | 3.74 → 4.62 |",
    "| light | `--warning`, `--sev-high` | #bc4c00 | #aa4500 | 3.98 → 4.62 |",
    "| light | `--error`, `--sev-critical` | #cf222e | #c01f2b | 4.14 → 4.64 |",
    "| light | `--sev-medium` | #9a6700 | #8d5e00 | 4.00 → 4.62 |",
    "| light | `--info`, `--sev-low` | #0969da | #0964d0 | 4.27 → 4.61 |",
    "| light | `--ai`, `--ev-ai` | #7c4ddb | #7747da | 4.38 → 4.67 |",
    "| dark | `--accent` | #4f8cff | #6399ff | 4.09 → 4.61 |",
    "| dark | `--error`, `--sev-critical` | #f14c4c | #f57e7e | 3.65 → 4.67 |",
    "",
    "Secondary text on a selected chip, a selected segment or a tinted row (counts, a failed scan's time) uses `--muted`",
    "there instead of `--text-dim`: raising `--text-dim` everywhere for a handful of selected states would flatten the",
    "difference between primary and secondary text across the app. The e2e suite (`frontend/e2e/pages.spec.ts`) runs the",
    "`color-contrast` rule on every screen, in both themes.",
    "",
    "Round 3, the Apple design colour roles (`docs/02-DESIGN.md`): graphite and paper surfaces, one action blue with white labels,",
    "link and focus colours of their own, teal info. Every text colour was set by the smallest lightness step that reaches 4.5:1 on",
    "every solid surface (a hovered row included) and on its own badge tint; `frontend/scripts/glass-contrast.mts` checks every",
    "pair below on each `npm run check`, with and without Increase contrast (worst pair per surface):",
    "",
    solidTable(),
    "",
    `**${hits.length} element${hits.length === 1 ? "" : "s"}** fail now.`,
    "",
    "## By Glass effect level, and with Increase contrast",
    "",
    "| Glass effect | Theme | Screens audited | Failing elements | Screens with a failure | Needs review (axe can't compute) |",
    "|---|---|---|---|---|---|",
    ...MODES.flatMap(({ key: level }) =>
      (["dark", "light"] as const).map((theme) => {
        const failing = hits.filter((h) => h.level === level && h.theme === theme);
        return `| ${level} | ${theme} | ${screens.length} | ${failing.length} | ${screens.length - passing(level, theme).length} | ${review.get(`${level}|${theme}`) ?? 0} |`;
      }),
    ),
    "",
    "Why axe could not decide (both themes together; axe's own reason keys: `bgOverlap` another element overlaps the text,",
    "`bgGradient` / `bgImage` a gradient or image is behind it, `bgFilter` a backdrop filter is behind it, `pseudoContent` a",
    "pseudo-element draws behind it, `shortTextContent` / `nonBmp` too little text or icon glyphs, `equalRatio` text and",
    "background are the same colour):",
    "",
    "| Glass effect | Reason | Elements |",
    "|---|---|---|",
    ...[...reasons].sort().map(([k, n]) => `| ${k.split("|")[0]} | ${k.split("|")[1]} | ${n} |`),
    "",
    ...MODES.flatMap(({ key: level }) => [`Passing at ${level}, dark: ${passing(level, "dark").join(", ") || "none"}.`, "", `Passing at ${level}, light: ${passing(level, "light").join(", ") || "none"}.`, ""]),
    "## By colour",
    "",
    "| Theme | Token (text) | Text | Background | Ratio | Elements |",
    "|---|---|---|---|---|---|",
    ...[...byColour.values()]
      .sort((a, b) => b.n - a.n || a.ratio - b.ratio)
      .map((r) => {
        const bgName = label(r.bg, names[r.theme as "dark" | "light"]);
        return `| ${r.theme} | ${label(r.fg, names[r.theme as "dark" | "light"]) || "(none)"} | ${r.fg} | ${r.bg}${bgName ? ` (${bgName})` : ""} | ${r.ratio}:1 | ${r.n} |`;
      }),
    "",
    "## By screen",
    "",
    "| Glass effect | Theme | Screen | Elements |",
    "|---|---|---|---|",
    ...[...byScreen].sort().map(([k, n]) => `| ${k.split("|")[0]} | ${k.split("|")[1]} | ${k.split("|")[2]} | ${n} |`),
    "",
    "## Every element",
    "",
    "| Glass effect | Theme | Screen | Element | Text | Background | Ratio |",
    "|---|---|---|---|---|---|---|",
    ...hits.map((h) => `| ${h.level} | ${h.theme} | ${h.screen} | \`${h.target.replace(/\|/g, "\\|").slice(0, 120)}\` | ${h.fg} | ${h.bg} | ${h.ratio}:1 |`),
    "",
  ];
  writeFileSync(join(__dirname, "../../docs/contrast-audit.md"), lines.join("\n"));
  writeFileSync(join(__dirname, "../test-results/contrast-failing.json"), JSON.stringify({ dark: [...new Set(hits.filter((h) => h.theme === "dark").map((h) => h.screen))], light: [...new Set(hits.filter((h) => h.theme === "light").map((h) => h.screen))] }));
});
