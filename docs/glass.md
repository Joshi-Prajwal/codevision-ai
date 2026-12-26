# Glass

CodeVision's surfaces can look like frosted glass, macOS and iOS style, wherever a surface floats above something and the
look helps. Wherever people read code or long text, surfaces stay solid. **Settings → Appearance → Glass effect** sets how
strong the look is, from 0 % (fully solid, the app as it was) to 100 %, in steps of 0, 10, 20, 30, 40, 50, 70 and 100 %. The
default is 40 %.

## How the level works

- The setting is `workbench.glassEffect` (registry: `frontend/src/lib/settings/registry.ts`), saved per account and synced.
  The API and the settings JSON accept only the slider's steps.
- `frontend/src/lib/glass.ts` turns the saved value into the level actually applied and sets `--glass-level` (0 to 1) on
  `<html>`. Every glass surface reads that one variable, so a change applies everywhere at once. The before-paint script in
  `frontend/src/app/layout.tsx` applies the saved level before the first frame.
- The applied level is **0 (fully solid)** when:
  - the browser has no `backdrop-filter` (also caught in CSS by `@supports`);
  - forced colours / high contrast is on (also in CSS by `@media (forced-colors: active)`, which paints the system colours);
  - the OS asks for more contrast (Increase contrast; also in CSS by `@media (prefers-contrast: more)`);
  - the OS asks for reduced transparency and the user has not chosen a level themselves. Moving the slider (or saving any
    level other than the default) is the user's choice, and from then on it wins. Until then a CSS media query keeps the
    first frame solid too.
- At 0 %, `data-glass="off"` is set on `<html>`: no blur layer exists, every fill is opaque and the backdrop is not drawn.
  The surfaces are then the solid colours the app had before (`--glass-solid-*`).
- Settings → Appearance explains, under the slider, when the OS or the browser overrides the setting.

## Tokens (`frontend/src/app/globals.css`)

| Token | Meaning |
|---|---|
| `--glass-level` | 0 to 1, set from the setting. Everything below scales with it. |
| `--glass-solid-base / -overlay / -popover` | The surface's colour at level 0 (the solid surface it replaces). |
| `--glass-tint-*` | The tint at level 1; the colour moves from the solid one to the tint as the level rises. Docked chrome moves toward the page itself (`--bg`), so bars stay quiet at rest. |
| `--glass-min-*` | The lowest opacity of each level, reached at 100 %. Computed from contrast (below). |
| `--glass-blur-overlay / -popover` | The blur at 100 %: 24 px for both, with saturate 1.4; any level above 0 blurs at least 8 px. |
| `--backdrop-a`, `--backdrop-b` | The two soft glows of the calm backdrop, on the pages that ask for it. |
| `--glass-edge` | The hairline edge (an inset 1 px ring) at full strength. |
| `--glass-shine` | The inner top highlight at full strength. |
| `--glass-light`, `--glass-inner` | Floating glass only: the light on the top-left edge and the soft shade inside the lower edge, at full strength. |
| `--field-a`, `--field-b` | The sign-in colour field's two glows (`.color-field`). |
| `--grouped`, `--sh-card` | Content cards: Apple's grouped background, solid at every level, with one soft elevation (`.card`). |

The glass never changes a text colour.

## Primitives

Glass is the functional layer only: controls and navigation that float above content. Three classes, one per level, all
built on the same rule: the tint at an opacity that falls from 1 to `--glass-min-*` as the level rises, the hairline edge
and the inner highlight at the level's strength, and the level's shadow. Every rule sets `-webkit-backdrop-filter` too
(Safari before 18); a browser with neither gets the solid surfaces on purpose (`@supports`).

| Class | Used for | Blur | Shadow |
|---|---|---|---|
| `glass-base` | Docked chrome: top bar, activity rail, status bar, sidebar, panel headers, editor tabs | none | none |
| `glass-overlay` | Dialogs, the command palette, and the sign-in and terms cards (sheets: the only thing on their screen) | 24 px at 100 % | large |
| `glass-popover` | Menus, tooltips, toasts, the finding hover card and actions menu, the evidence popover, notifications | 24 px at 100 % | medium |

**Floating glass** (`glass-overlay`, `glass-popover`) also catches light: a bright edge on its top-left that fades toward the far
edge, and a soft shade inside its lower edge. Both are inset shadows (an inner edge gradient drawn with a top-left inset, the top
highlight and a dimmer bottom-right inset), so they add no layer, and both scale with the level: gone at 0 %, with Increase
contrast and in forced colours. Docked chrome keeps the even hairline. All three levels are the regular, more opaque material
meant for text; the clear material is not used anywhere. The pointer-following highlight (`.sheen`) stays on the top bar's
controls only. `e2e/glass.spec.ts` checks the edge light at 100 % and its absence at 0 %.

Content is never glass. Cards (the Home KPIs and activity feed, the overview panels, the Security Center tiles, every
`Card`) use `.card`: `--grouped` with `--sh-card`. `glass-solid` paints the enclosing glass surface's own solid colour: diffs
inside a glass dialog use it, so code never sits on translucency.

Docked chrome has **no blur**: nothing moves behind it, so a blur would look the same but would be redrawn whenever the page
repaints (see Performance). Only dialogs and popovers, which float over real content, blur what is behind them, so at most
two or three blurred layers are ever visible at once (a dialog, and a menu or toast over it).

**The backdrop.** Two radial glows in a static `body::before`, only on Home, terms, onboarding and the 404 (the page calls
`useGlow()`, which sets `data-glow` on `<html>`), at half of `--glass-level`. The workspace, reports, settings and every other
work screen are flat. No motion, no image, not printed, not drawn at 0 %. The sign-in page has the colour field instead: the
same two glows, larger and drifting slowly (`docs/motion.md`), absent at 0 %.

**Scroll edge effect.** Bars stay quiet at rest. `<ScrollEdge />`, first inside each main scroller, draws a soft fade under
the top edge only while content is scrolled beneath it: a CSS scroll-driven animation where the browser has
`animation-timeline: scroll()` (no script, on the compositor), otherwise a 1 px sentinel watched by an
`IntersectionObserver` (no scroll listener). It replaces a filled bar as the separation between bar and content.

## Where glass is used, and where not

| Screen | Glass | Solid, and why |
|---|---|---|
| Sign in, terms | The card (overlay), a sheet over the colour field (sign-in) or the backdrop (terms) | The slide control's track is solid |
| Onboarding | Nothing new: the page has no card | The text sits on the page |
| Home | Top bar, rail, status bar (base) | The summary cards and Recent activity (content: `.card`), the scan queue table |
| Repository overview | Chrome | The overview cards (`.card`), findings rows and charts |
| Workspace | Chrome, the explorer sidebar (with the outline and queue), editor tabs, the AI panel's and bottom panel's headers (base); the finding hover card, lightbulb and actions menus (popover) | The editor, breadcrumb, blame bar, freshness and notice rows, findings list and finding detail, chat and assistant, terminal, problems and logs: code and long text |
| Search, source control, pull requests | Chrome | Results, changes and diffs |
| Fix review, the one-shot review | Chrome; the review dialog (overlay) | The diffs, inside the dialog too (`glass-solid` or their own solid fill) |
| Security Center, security report | Chrome | The repository tiles (`.card`), findings, the report |
| Final report, stored report, history and compare | Chrome | Reports and tables: long text |
| Settings (every section, the settings JSON, keyboard shortcuts) | Chrome; the live preview of the Glass effect | Settings content, the JSON editor, the shortcuts list |
| Legal pages | — | Long text: the whole page is solid |
| Dialogs, command palette | Overlay | Code and diffs inside them |
| Menus, tooltips, toasts, notifications | Popover | — |
| The tour | — | The card and spotlight stay solid and nothing behind the tour is blurred, ever |
| Monaco's own context menu | — | Monaco draws it in its own shadow DOM; it stays solid (colours from our tokens) |

## Contrast: readable at every level

Text on glass must reach WCAG AA (4.5:1 for body text) against the **worst** backdrop that can sit behind it, in both themes,
at every slider step. The glass never changes a text colour; instead each level keeps a minimum opacity.

`frontend/scripts/glass-contrast.mts` computes, for every theme and level, the lowest opacity at which every text colour
(`--text`, `--text-muted`, `--text-dim`, `--link`, `--success`, `--warning`, `--error`, `--info`, `--ai`) reaches 4.5:1,
and `npm run check` fails if a `--glass-min-*` token is below it or any step falls under 4.5:1. Worst-case backdrops:

- **base**: the page colour and each glow at full strength (nothing else is behind docked panels).
- **popover**: each content colour (text, syntax, status and severity colours) covering 35 % of the area over the page. Every
  level above 0 blurs at least 8 px, which averages glyphs and gaps; a dense line of code is about 25–30 % ink.
- **overlay**: the same content mix under the dialog scrim.
- **page**: text drawn straight on the page, over the glows at the level's strength.

Worst-case contrast of the weakest text colour per level:

| Theme | Surface | `--glass-min-*` | needed (4.5:1) | 0 % | 10 % | 20 % | 30 % | 40 % | 50 % | 70 % | 100 % |
|---|---|---|---|---|---|---|---|---|---|---|---|
| dark | base | 0.7 | 0.000 | 5.33 | 5.40 | 5.46 | 5.52 | 5.58 | 5.64 | 5.74 | 5.86 |
| dark | overlay | 0.84 | 0.000 | 4.99 | 5.02 | 5.04 | 5.07 | 5.09 | 5.11 | 5.16 | 5.21 |
| dark | popover | 0.94 | 0.818 | 4.99 | 5.00 | 5.00 | 5.01 | 5.02 | 5.03 | 5.04 | 5.05 |
| dark | page | — | — | 5.86 | 5.86 | 5.86 | 5.86 | 5.86 | 5.86 | 5.86 | 5.86 |
| light | base | 0.72 | 0.000 | 5.30 | 5.24 | 5.19 | 5.14 | 5.10 | 5.05 | 4.97 | 4.87 |
| light | overlay | 0.94 | 0.847 | 5.30 | 5.27 | 5.23 | 5.20 | 5.17 | 5.14 | 5.07 | 4.98 |
| light | popover | 0.92 | 0.782 | 5.30 | 5.27 | 5.24 | 5.21 | 5.18 | 5.15 | 5.09 | 5.00 |
| light | page | — | — | 4.87 | 4.87 | 4.87 | 4.87 | 4.87 | 4.87 | 4.87 | 4.87 |

The same script checks the solid colour roles (`docs/contrast-audit.md` has the table): every text colour on every solid
surface (page, surface, elevated, grouped, sunken and a hovered row) and on its own tint, the white label on the action blue,
the action blue and the focus ring at 3:1, and, with Increase contrast, the borders at 3:1.

**Increase contrast.** With `prefers-contrast: more` every glass surface is solid at any setting (`lib/glass.ts` applies level
0 like forced colours, and CSS does the same before the script runs), the glows are gone, tertiary text is as strong as
secondary, borders reach 3:1 on every surface and the focus ring is 3 px. Settings → Appearance says so under the slider:
"Increase contrast is on, so every surface is solid." `e2e/contrast-more.spec.ts` checks it.

**axe.** The colour-contrast audit (`CV_CONTRAST_AUDIT=1 npx playwright test e2e/contrast-audit.spec.ts`, written to
`docs/contrast-audit.md`) runs axe's `color-contrast` rule on every main screen in both themes at 0, 40 and 100 %: no element
fails at any of them. axe cannot compute contrast over a translucent or blurred surface or over a gradient; it lists those as
"needs review" (the audit reports the count per level and why) instead of guessing, and the model above covers them. The e2e
suite keeps the rule on for every screen (`e2e/pages.spec.ts`; `CV_GLASS=<level>` runs any spec at a chosen level), and
`e2e/glass.spec.ts` tests the slider, solid content cards at every level, the 24 px floating blur and the scroll edge.

Focus rings, selected, hover and disabled states are unchanged by the glass: focus is a 2 px `--focus` outline (3 px with
Increase contrast), selection keeps its tint and its inset bar, disabled keeps its lowered opacity.

## Performance

Measured with `requestAnimationFrame` in headless Chromium (software rendering, so absolute times are high; compare the
columns), 240 frames each: a 6000-line file scrolled in the editor, and the findings list scrolled, with the workspace open.

| Build | Editor scroll, mean frame | Findings list scroll, mean frame |
|---|---|---|
| Before (solid design) | 36.5–37.0 ms | 17.2–17.9 ms |
| Glass 0 % | 36.4–38.9 ms | 17.2–17.3 ms |
| Glass 40 % | 37.8 ms | 17.5 ms |
| Glass 100 % | 37.0 ms | 17.1 ms |
| Glass 40 %, with a blur on docked chrome (not shipped) | 35.7–36.5 ms | 34.0–37.0 ms |

The last row is why docked chrome and cards have no blur. `will-change` is not used; nothing that animates or scrolls is
blurred. Screens keep their layout at 1440 px and 390 px with no horizontal scroll at any level (`e2e/pages.spec.ts`).

### The Apple design work (materials, motion, type, colour)

Measured with the same method before and after (`requestAnimationFrame` and a long-task observer in headless Chrome, 4x
CPU throttling, 1440 x 700, dark theme, 240 frames of scrolling, median of three runs): the editor, the findings list,
History (trend and compare) and the final report, at Glass 0, 40 and 100 %.

| Screen | Glass | Mean frame before | after | change | Long tasks before → after |
|---|---|---|---|---|---|
| findings list | 0 % | 19.65 ms | 20.69 ms | +5.3 % | 5 → 6 |
| findings list | 40 % | 19.03 ms | 19.72 ms | +3.6 % | 5 → 6 |
| findings list | 100 % | 18.47 ms | 19.79 ms | +7.1 % | 5 → 5 |
| history | 0 % | 35 ms | 33.4 ms | -4.6 % | 9 → 9 |
| history | 40 % | 35.69 ms | 33.54 ms | -6.0 % | 9 → 9 |
| history | 100 % | 27.71 ms | 34.86 ms | +25.8 % | 7 → 9 |
| reports | 0 % | 17.36 ms | 17.57 ms | +1.2 % | 5 → 5 |
| reports | 40 % | 17.5 ms | 17.5 ms | +0.0 % | 5 → 5 |
| reports | 100 % | 17.5 ms | 17.5 ms | +0.0 % | 5 → 5 |
| workspace editor | 0 % | 19.51 ms | 19.03 ms | -2.5 % | 5 → 5 |
| workspace editor | 40 % | 18.26 ms | 18.82 ms | +3.1 % | 5 → 5 |
| workspace editor | 100 % | 18.54 ms | 19.17 ms | +3.4 % | 5 → 5 |

History is the noisy screen: its own periodic re-renders (the mock queue ticks every 900 ms) make 8 to 16 long tasks per
run. Its 100 % row was measured nine more times on `main` and on this branch: 30–49 ms against 35–41 ms, with the same
script time, so there is no consistent regression there. Two things that could only cost were simplified anyway: the
scroll edge uses one IntersectionObserver flip instead of a scroll-driven animation, and the tab indicator is placed
again only when the selection or the tabs change, not on every render.
