// The contrast model for the glass surfaces. Run: node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/glass-contrast.mts [--table]
//
// A glass surface is its tint colour at an opacity that falls from 1 (Glass effect 0 %) to a per-surface minimum (100 %),
// over whatever is behind it. Text colours were tuned to just reach WCAG AA (4.5:1) on the solid surfaces, so any
// translucency over a backdrop that is lighter (dark theme) or darker (light theme) than the surface could break it. This
// script finds, per theme and surface, the lowest opacity at which every text colour still reaches 4.5:1 against the
// worst backdrop that can sit behind that surface, and `npm run check` fails if a `--glass-min-*` token in globals.css is
// below it. The text is never darkened or lightened: the surface keeps a minimum opacity instead.
//
// Worst-case backdrops (colours composited in sRGB, as axe does):
//   base           docked panels over the app backdrop: the page colour and the backdrop's two glows at full strength.
//   popover        menus, tooltips, toasts, hover cards over page content: each content colour (text, syntax, status and
//                  severity colours) covering 35 % of the area over the page colour. A backdrop blur of at least 8 px (every
//                  level above 0 has one) averages glyphs and gaps; a dense line of code is about 25-30 % ink, so 35 % is
//                  the worst case, and a full-coverage extreme cannot sit behind a popover.
//   overlay        dialogs and the command palette: the same content mix under the dialog scrim.
//   page           text drawn straight on the page (headings, report text): the page colour with the backdrop's glows,
//                  which grow with the level; checked like a surface with no tint at all.
//
// Beyond the glass, the same script checks the solid colour roles (`solidFailures`), in both themes and again with the
// Increase Contrast tokens (`@media (prefers-contrast: more)`):
//   - every text colour on every solid surface, and status text on its own tint (a badge, a tinted row): 4.5:1;
//   - the white label on the action blue: 4.5:1; the action blue and the focus ring against every surface: 3:1;
//   - with Increase Contrast, the borders that identify controls against every surface: 3:1.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type RGB = [number, number, number];
export type Theme = "dark" | "light";
export type Surface = "base" | "overlay" | "popover" | "page";

export const SURFACES: Surface[] = ["base", "overlay", "popover"];
/** Every row the model reports: the four glass levels and the page itself. */
export const ROWS: Surface[] = [...SURFACES, "page"];
export const STEPS = [0, 10, 20, 30, 40, 50, 70, 100];
/** Text colours that appear on glass (all must reach 4.5:1). */
export const TEXT_TOKENS = ["--text", "--text-muted", "--text-dim", "--link", "--success", "--warning", "--error", "--info", "--ai"];
/** The share of an area that content can cover behind a blurred surface: a dense line of code is about 25-30 % ink. */
export const INK = 0.35;
/** Content colours that can show through a blurred popover or dialog. */
const CONTENT = ["--text", "--text-muted", "--syntax-keyword", "--syntax-string", "--syntax-function", "--syntax-type", "--syntax-number", "--link", "--accent", "--success", "--warning", "--error", "--info", "--sev-medium", "--ai"];

const here = dirname(fileURLToPath(import.meta.url));
export const CSS_PATH = join(here, "../src/app/globals.css");

function block(css: string, selector: string): string {
  const start = css.indexOf(selector);
  if (start < 0) throw new Error(`globals.css has no ${selector}`);
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i++) {
    if (css[i] === "{") depth++;
    if (css[i] === "}" && --depth === 0) return css.slice(start, i);
  }
  throw new Error(`unclosed ${selector}`);
}

export function parseColour(v: string): { rgb: RGB; a: number } | null {
  const s = v.trim();
  const hex = /^#([0-9a-f]{6})$/i.exec(s);
  if (hex) return { rgb: [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)) as RGB, a: 1 };
  const fn = /^rgb\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)$/i.exec(s);
  if (fn) return { rgb: [Number(fn[1]), Number(fn[2]), Number(fn[3])], a: fn[4] === undefined ? 1 : Number(fn[4]) };
  return null;
}

const MORE = "@media (prefers-contrast: more) {";

/** Every custom property of a theme (dark = :root; light = :root plus the light overrides), as raw text. With `more`, the
 * Increase Contrast overrides inside `@media (prefers-contrast: more)` apply on top: its `:root` block (both themes), then
 * `:root:not([data-theme="light"])` (dark) or `:root[data-theme="light"]` (light). */
export function themeVars(css: string, theme: Theme, more = false): Map<string, string> {
  const vars = new Map<string, string>();
  const read = (src: string, sel: string) => {
    for (const [, name, value] of block(src, sel).matchAll(/(--[\w-]+):\s*([^;]+);/g)) vars.set(name, value.trim());
  };
  read(css, ":root {");
  if (theme === "light") read(css, ':root[data-theme="light"] {');
  if (more) {
    const media = block(css, MORE).slice(MORE.length);
    read(media, ":root {");
    read(media, theme === "dark" ? ':root:not([data-theme="light"]) {' : ':root[data-theme="light"] {');
  }
  return vars;
}

const lin = (c: number) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const lum = ([r, g, b]: RGB) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
export const ratio = (a: RGB, b: RGB) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const mix = (top: RGB, alpha: number, under: RGB): RGB => top.map((c, i) => c * alpha + under[i] * (1 - alpha)) as RGB;

function colour(vars: Map<string, string>, name: string): { rgb: RGB; a: number } {
  let raw = vars.get(name);
  for (let hops = 0; raw && hops < 4; hops++) { // follow var(--other)
    const ref = /^var\((--[\w-]+)\)$/.exec(raw.trim());
    if (!ref) break;
    raw = vars.get(ref[1]);
  }
  const c = raw ? parseColour(raw) : null;
  if (!c) throw new Error(`${name} is missing or is not a plain colour (hex or rgb())`);
  return c;
}

/** The backdrops that can sit behind each surface, for one theme. */
function backdrops(vars: Map<string, string>, surface: Surface): RGB[] {
  const bg = colour(vars, "--bg").rgb;
  if (surface === "base") return ["--bg", "--backdrop-a", "--backdrop-b"].map((n) => colour(vars, n).rgb);
  const page = CONTENT.map((n) => mix(colour(vars, n).rgb, INK, bg));
  page.push(bg);
  if (surface === "popover") return page;
  const scrim = colour(vars, "--scrim");
  return page.map((p) => mix(scrim.rgb, scrim.a, p));
}

/** Opacity of a surface at a Glass effect level (0 to 1): 1 at 0, the surface's minimum at 1. */
export const opacityAt = (level: number, min: number) => 1 - level * (1 - min);

export interface Row {
  theme: Theme;
  surface: Surface;
  /** `--glass-min-<surface>` in globals.css. */
  min: number;
  /** The lowest opacity at which every text colour reaches 4.5:1 on every backdrop. */
  required: number;
  /** The worst contrast (text colour, backdrop) at each slider step. */
  worst: Record<number, { ratio: number; text: string }>;
}

export function model(css = readFileSync(CSS_PATH, "utf8")): Row[] {
  const rows: Row[] = [];
  for (const theme of ["dark", "light"] as Theme[]) {
    const vars = themeVars(css, theme);
    // Text straight on the page: the glows are drawn at the level's strength over --bg (the worst point is a glow's centre).
    const bg = colour(vars, "--bg").rgb;
    const glows = ["--backdrop-a", "--backdrop-b"].map((n) => colour(vars, n).rgb);
    const pageWorst = (level: number) => {
      let worst = { ratio: Infinity, text: "" };
      for (const name of TEXT_TOKENS) for (const b of [bg, ...glows.map((g) => mix(g, level, bg))]) {
        const r = ratio(colour(vars, name).rgb, b);
        if (r < worst.ratio) worst = { ratio: r, text: name };
      }
      return worst;
    };
    const pageRow: Row = { theme, surface: "page", min: 0, required: 0, worst: {} };
    for (const s of STEPS) pageRow.worst[s] = pageWorst(s / 100);
    for (const surface of SURFACES) {
      const tint = colour(vars, `--glass-tint-${surface}`).rgb; // the tint at level 1
      const solid = colour(vars, `--glass-solid-${surface}`).rgb; // the colour at level 0 (the solid surface); the tint blends toward --glass-tint with the level
      const min = Number(vars.get(`--glass-min-${surface}`));
      if (!Number.isFinite(min)) throw new Error(`--glass-min-${surface} is missing in the ${theme} theme`);
      const backs = backdrops(vars, surface);
      const worstAt = (alpha: number, level = 1) => {
        const t = mix(tint, level, solid);
        let worst = { ratio: Infinity, text: "" };
        for (const name of TEXT_TOKENS) for (const b of backs) {
          const r = ratio(colour(vars, name).rgb, mix(t, alpha, b));
          if (r < worst.ratio) worst = { ratio: r, text: name };
        }
        return worst;
      };
      // The lowest opacity that keeps the worst pair at 4.5:1 (contrast only falls as the opacity falls).
      let lo = 0, hi = 1;
      if (worstAt(1).ratio < 4.5) lo = 1; // the solid surface itself is below 4.5: the model cannot help (reported as required 1)
      else for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (worstAt(m).ratio >= 4.5) hi = m; else lo = m; }
      const required = lo === 1 && worstAt(1).ratio < 4.5 ? 1 : hi;
      const worst: Row["worst"] = {};
      for (const s of STEPS) worst[s] = worstAt(opacityAt(s / 100, min), s / 100);
      rows.push({ theme, surface, min, required, worst });
    }
    rows.push(pageRow);
  }
  return rows;
}

/** Problems for `npm run check`: a minimum opacity below what the text colours need, or a solid surface below 4.5:1. */
export function failures(css?: string): string[] {
  const out: string[] = [];
  for (const r of model(css)) {
    if (r.min + 1e-9 < r.required) out.push(`${r.theme} ${r.surface}: --glass-min-${r.surface} is ${r.min} but the text colours need at least ${r.required.toFixed(3)}`);
    for (const s of STEPS) if (r.worst[s].ratio < 4.5) out.push(`${r.theme} ${r.surface} at ${s} %: ${r.worst[s].text} reaches only ${r.worst[s].ratio.toFixed(2)}:1`);
  }
  return out;
}

export function table(rows = model()): string {
  const lines = ["| Theme | Surface | `--glass-min-*` | needed (4.5:1) | " + STEPS.map((s) => `${s} %`).join(" | ") + " |", "|---|---|---|---|" + STEPS.map(() => "---").join("|") + "|"];
  for (const r of rows) lines.push(`| ${r.theme} | ${r.surface} | ${r.surface === "page" ? "—" : r.min} | ${r.surface === "page" ? "—" : r.required.toFixed(3)} | ${STEPS.map((s) => r.worst[s].ratio.toFixed(2)).join(" | ")} |`);
  return lines.join("\n");
}

// ── Solid colour roles ───────────────────────────────────────

/** The solid surfaces text sits on (a hovered row included). */
export const SOLID = ["--bg", "--surface", "--elevated", "--grouped", "--sunken", "--hover"];
/** Text colours that only appear on solid surfaces (findings, badges), on top of TEXT_TOKENS. */
const SOLID_TEXT = [...TEXT_TOKENS, "--sev-critical", "--sev-high", "--sev-medium", "--sev-low", "--sev-info", "--ev-deterministic", "--ev-ai", "--ev-validated"];
/** Text on a tint of a colour (badges and pills at 12 %, the evidence badge at 10 %, a danger button's hover at 16 %, a
 * selected chip or row on the action blue's tint), as the components draw them: [text, tint, alpha]. */
const TINTS: [string, string, number][] = [
  ...["--success", "--warning", "--error", "--info", "--ai", "--sev-critical", "--sev-high", "--sev-medium", "--sev-low", "--sev-info", "--ev-ai", "--ev-validated", "--text-muted"].map((t): [string, string, number] => [t, t, 0.12]),
  ["--ev-deterministic", "--ev-deterministic", 0.1],
  ["--error", "--error", 0.16],
  ["--link", "--accent", 0.12],
  ["--text-muted", "--accent", 0.14],
  ["--text", "--accent", 0.16],
];

export interface Pair {
  theme: Theme;
  /** Increase Contrast (prefers-contrast: more). */
  more: boolean;
  kind: "text" | "tint" | "label" | "non-text" | "border";
  fg: string;
  on: string;
  ratio: number;
  need: number;
}

/** Every solid pair the colour roles promise, in both themes, with and without Increase Contrast. */
export function solidPairs(css = readFileSync(CSS_PATH, "utf8")): Pair[] {
  const out: Pair[] = [];
  for (const theme of ["dark", "light"] as Theme[])
    for (const more of [false, true]) {
      const vars = themeVars(css, theme, more);
      const rgb = (n: string) => colour(vars, n).rgb;
      const add = (kind: Pair["kind"], fg: string, on: string, ratio: number, need: number) => out.push({ theme, more, kind, fg, on, ratio, need });
      for (const s of SOLID) {
        for (const t of SOLID_TEXT) add("text", t, s, ratio(rgb(t), rgb(s)), 4.5);
        for (const [t, tint, a] of TINTS) add("tint", t, `${tint} ${Math.round(a * 100)} % on ${s}`, ratio(rgb(t), mix(rgb(tint), a, rgb(s))), 4.5);
        // (fills and rings sit on surfaces at rest, never on a hovered row)
        if (s !== "--hover") for (const n of ["--accent", "--focus"]) add("non-text", n, s, ratio(rgb(n), rgb(s)), 3);
        if (more) for (const b of ["--border", "--border-strong"]) add("border", b, s, ratio(rgb(b), rgb(s)), 3);
      }
      for (const fill of ["--accent", "--accent-strong"]) add("label", "--on-accent", fill, ratio(rgb("--on-accent"), rgb(fill)), 4.5);
    }
  return out;
}

/** Solid pairs below their minimum, for `npm run check`. */
export function solidFailures(css?: string): string[] {
  return solidPairs(css)
    .filter((p) => p.ratio + 1e-9 < p.need)
    .map((p) => `${p.theme}${p.more ? " (increase contrast)" : ""}: ${p.fg} on ${p.on} is ${p.ratio.toFixed(2)}:1, needs ${p.need}:1`);
}

/** The worst pair of each kind per surface, as a Markdown table (docs/contrast-audit.md). */
export function solidTable(pairs = solidPairs()): string {
  const kinds: Pair["kind"][] = ["text", "tint", "label", "non-text", "border"];
  const lines = ["| Theme | Mode | Surface | Text (4.5) | Text on its tint (4.5) | White on action blue (4.5) | Action blue, focus ring (3) | Borders (3) |", "|---|---|---|---|---|---|---|---|"];
  for (const theme of ["dark", "light"] as Theme[])
    for (const more of [...new Set(pairs.map((p) => p.more))])
      for (const s of SOLID) {
        const cells = kinds.map((k) => {
          const ps = pairs.filter((p) => p.theme === theme && p.more === more && p.kind === k && (k === "label" || p.on === s || p.on.endsWith(` on ${s}`)));
          if (!ps.length) return "—";
          const w = ps.reduce((a, b) => (b.ratio < a.ratio ? b : a));
          return `${w.ratio.toFixed(2)} (\`${w.fg}\`)`;
        });
        lines.push(`| ${theme} | ${more ? "Increase contrast" : "standard"} | \`${s}\` | ${cells.join(" | ")} |`);
      }
  return lines.join("\n");
}

if (process.argv[1] && process.argv[1].endsWith("glass-contrast.mts")) {
  const rows = model();
  if (process.argv.includes("--table")) console.log(table(rows) + "\n\n" + solidTable());
  else for (const r of rows) console.log(`${r.theme.padEnd(5)} ${r.surface.padEnd(8)} min ${r.min}  needs ${r.required.toFixed(3)}  worst at 40 %: ${r.worst[40].ratio.toFixed(2)} (${r.worst[40].text})`);
  const bad = [...failures(), ...solidFailures()];
  if (bad.length) { console.error(bad.join("\n")); process.exit(1); }
}
