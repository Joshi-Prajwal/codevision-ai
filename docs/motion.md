# Motion

CodeVision moves rarely and briefly. Motion explains a change of place (a dialog arriving, a panel opening, a toast
leaving the stack) or marks the one moment that matters most: a finding's evidence. It never decorates, never delays
input and never animates anything people do often. Apple's guidance it follows (`motion.md`): purposeful, brief,
cancellable, and "generally avoid adding motion to UI interactions that occur frequently".

## Tokens (`frontend/src/app/globals.css`)

| Token | Value | Used for |
|---|---|---|
| `--duration-micro` | 120 ms | Hover and press feedback, fades, tooltips (also Tailwind's default transition) |
| `--duration-control` | 200 ms | Toasts arriving |
| `--duration-sheet` | 280 ms | Dialogs, side sheets and the command palette arriving |
| `--duration-sheet-exit` | 180 ms | The same leaving (about 70 % of the entry) |
| `--duration-signature` | 360 ms | The longest anything may take: the evidence card moment |
| `--spring` (`ease-spring`) | `linear(…)` with about 1 % overshoot; `cubic-bezier(0.25, 1.05, 0.4, 1)` where `linear()` is unsupported | Things that arrive: sheets, menus, toasts, the tab indicator, the switch knob |
| `--ease-out` / `--ease-in` | `cubic-bezier(0.2, 0, 0, 1)` / `cubic-bezier(0.4, 0, 1, 1)` | Plain entries / every exit |

Only `transform` and `opacity` animate. Colours change at once or with the 120 ms default; nothing animates width,
height, blur or position. The dialog dim only fades.

A control's enabled or disabled state is not animated: a button's dimming (50 % opacity) changes at once, so a button that has just
been enabled is never half-transparent for a frame. (A Button that transitioned its opacity measured 1.76:1 in the frame after
the shortcut dialog's Save was enabled; `e2e/button-enabled.spec.ts` holds it.)

## Where motion is used, and why

| What | Motion | Why |
|---|---|---|
| Dialogs and side sheets (`Modal`, `Drawer`) | Scale 0.96 → 1 (a side sheet: 24 px from its edge) with opacity, 280 ms on the spring; out in 180 ms, ease in. CSS transitions with `@starting-style` and `allow-discrete` on the native `<dialog>` | Says a new layer arrived over the page. Focus lands inside at once; Esc closes it at any point; a closing dialog is `inert` and `aria-hidden` at once and focus returns to the opener at once |
| Command palette | The same, as CSS animations Radix waits for (`.palette`) | Same layer as a dialog. While it fades out it is inert and hidden; focus returns to the opener at once and again after Radix unmounts it |
| Menus and popovers (`Dropdown`, notifications, finding actions) | Scale 0.97 → 1 with opacity from the trigger's edge (`transform-origin`), 180 ms on the spring; they close at once | Shows where the menu came from. Closing at once keeps repeated use quick |
| Tooltips | Fade, 120 ms | Present without drawing the eye |
| Toasts | Rise 8 px with opacity, 200 ms on the spring; out with a 140 ms fade; the stack slides into place when one leaves (FLIP with the Web Animations API, transform only) | Says what arrived and where the others went. A leaving toast is inert and hidden at once |
| Tab indicators (`Tabs`) | One bar per tab list slides to the selected tab: translate and scaleX, 240 ms on the spring | Shows the selection moved, not that a new one appeared. Placed without motion on first paint |
| Switch, checkbox | The knob moves on the spring, 160 ms; the tick scales in with opacity, 160 ms | Physical feedback for a toggle; transitions, so a quick reversal is smooth |
| Panels (sidebar, AI panel, bottom panel) | Opened from their toggle or shortcut, the content slides 12 px from the panel's edge with opacity, 240 ms | Says where the panel lives. Never while drag-resizing (a drag never takes this path) |
| Pages | The page's first paint fades with a 4 px rise, 220 ms (`animate-rise`); a page reached by navigation does the same on the shell's main area (Web Animations, no remount; the next navigation cancels it) | A calm arrival. React's view transitions need React 19.3; this app is on 19.2 |
| Lists | Only the first 6 rows of the scan queue and the activity feed enter staggered; rows that refilter (Security Center) never animate | A first look, not a show on every filter |
| Home counts | Count up the first time Home shows them in a session; never on a poll, refresh or later visit | Draws the eye once to the numbers |
| Numbers (Home, reports, health) | Each digit is a column of 0-9 that rolls to its digit, 360 ms (`CountUp`: transform only, drawn as generated content so the page text is the value once). A later change rolls from the old value to the new one | Shows a number changed, and by how much, without repainting text every frame |
| Sign-in | The sheet arrives with the sheet motion; the logo, title and line under it settle at 60, 120 and 180 ms. Behind it, a colour field: two soft glows drifting on 44 s and 58 s loops (transform only, two layers), paused off screen and in a background tab, still with reduced motion or reduced transparency, absent at Glass 0. "Slide to sign in": the thumb follows the pointer while dragged and springs to the end or back (280 ms); the label breathes between 70 % and full opacity (2.8 s) | A calm first screen; the slide is a physical gesture that also works as one click or key |
| Scan progress | A ring whose arc moves in steps, with a short gleam turning around it while the scan runs (transform) | Says it is still working without a moving bar |
| Rings (usage, health, report) | The arc sweeps into place once by rotation with opacity (280 ms); the stroke itself never animates | A first look at a measure |
| Confirmations | A check settles in (scale 0.6 → 1 with opacity, 200 ms on the spring): copy buttons, the success toast, the feedback form's sent state | Says the action took |
| Cards | Home's summary tiles enter in a short stagger (40 ms apart, four of them) and lift 2 px under the pointer (transform) | A first look; the lift says the pointer is on it |
| Change-set review | The first six hunks rise in as the review opens | Shows what the change contains, not a show for a long change |
| Admin feedback list | When it changes, rows that stay slide to their new place (FLIP with the Web Animations API, transform only, measured with offsetTop so a row caught mid-slide is measured right); new rows fade in, six at most | Says where the rows went |
| Skeletons | A soft shimmer (transform), paused when the skeleton is off screen | Says something is loading |
| Top bar | A faint highlight follows the pointer over the search control (CSS variables set once per frame) | The floating glass control answers the pointer, as Liquid Glass does. Off for touch, reduced motion, reduced transparency, Increase contrast and Glass 0 |
| Scroll edge | A soft fade under the top of the page, only while content is scrolled beneath it; scroll-driven, so it follows the scroll exactly | Lifts the bar off scrolled content without a filled bar (`docs/glass.md`) |

## Keeping it cheap

- Only `transform` and `opacity` animate, everywhere. The bars grow by `scaleX`, the rings sweep by rotation, the 404's lines
  fade in one after another, and a line a fix changed fades its tint by the decoration's opacity: nothing animates clip-path, a
  stroke, width, a colour or a filter. (Colours that change with the 120 ms default on hover and focus are colour changes, not
  movement.) `e2e/motion.spec.ts` checks every main screen's opening motion.
- At most one animated layer per element and no animated glass inside animated glass; `will-change` is not used (the browser
  promotes a running transform or opacity animation itself and drops it after).
- Infinite animations run only where they can be seen: every animation pauses while the tab is in the background
  (`data-hidden` on `<html>`), and the colour field, the slide label, skeletons and the scan ring pause while they are off
  screen (`lib/loops.ts`: one shared IntersectionObserver, no scroll listener).
- Entries are capped: the first six rows, hunks or new list items; never on every render, on typing, scrolling or list hover.
- A control's enabled or disabled state never animates its opacity (see above).

Measured with `e2e/perf-frames.spec.ts` (`CV_PERF=1`, a production build, 4x CPU throttling, 1440 x 700, dark, 240 frames of
scrolling each screen's main scroller, median of three runs), before and after this motion:

| Screen | Glass | Mean frame before | after | change | Long tasks before → after |
|---|---|---|---|---|---|
| home | 0 % | 18.06 ms | 17.29 ms | -4.3 % | 2 → 0 |
| home | 40 % | 17.85 ms | 17.22 ms | -3.5 % | 2 → 0 |
| home | 100 % | 18.27 ms | 17.08 ms | -6.5 % | 4 → 0 |
| workspace | 0 % | 16.81 ms | 16.67 ms | -0.8 % | 0 → 0 |
| workspace | 40 % | 16.67 ms | 16.67 ms | +0.0 % | 0 → 0 |
| workspace | 100 % | 16.67 ms | 16.74 ms | +0.4 % | 0 → 0 |
| findings | 0 % | 16.81 ms | 16.67 ms | -0.8 % | 0 → 0 |
| findings | 40 % | 16.81 ms | 16.74 ms | -0.4 % | 0 → 0 |
| findings | 100 % | 16.81 ms | 16.74 ms | -0.4 % | 0 → 0 |
| history | 0 % | 18.13 ms | 17.71 ms | -2.3 % | 5 → 5 |
| history | 40 % | 17.71 ms | 17.78 ms | +0.4 % | 5 → 5 |
| history | 100 % | 17.71 ms | 17.85 ms | +0.8 % | 5 → 5 |
| reports | 0 % | 16.67 ms | 16.67 ms | +0.0 % | 0 → 0 |
| reports | 40 % | 16.67 ms | 16.67 ms | +0.0 % | 0 → 0 |
| reports | 100 % | 16.67 ms | 16.67 ms | +0.0 % | 0 → 0 |
| usage | 0 % | 16.74 ms | 16.67 ms | -0.4 % | 0 → 0 |
| usage | 40 % | 16.67 ms | 16.67 ms | +0.0 % | 0 → 0 |
| usage | 100 % | 16.67 ms | 16.67 ms | +0.0 % | 0 → 0 |
| admin | 0 % | 16.67 ms | 16.67 ms | +0.0 % | 0 → 0 |
| admin | 40 % | 16.67 ms | 16.67 ms | +0.0 % | 0 → 0 |
| admin | 100 % | 16.67 ms | 16.67 ms | +0.0 % | 0 → 0 |

No frame-time change above +0.8 %. Home's long tasks fell from 2-4 to 0: its numbers used to count up by animating a custom
property, which repaints text on every frame; the rolling digits only move by transform. Most screens sit at the 16.67 ms frame
of a 60 Hz display, so the frame time shows only a cost large enough to miss a frame; the long-task count is the finer measure.
The workspace's sample files are too short to scroll, so its row is idle frames with the workspace open.

## The signature moment: a finding's evidence

When a finding is selected, its evidence card rises 8 px and fades in (200 ms), the source line's highlight sweeps once
across the line (from 80 ms, 240 ms), then the evidence-tier badge settles (scale 0.92 → 1 with opacity, from 200 ms,
160 ms): 360 ms in all, once per selection. Selecting another finding remounts the card, which cancels the moment at
once. It is the one place the app spends motion, because it frames what the product is about: every finding shows its
evidence.

## What never moves

Typing, scrolling (beyond the scroll edge's fade, which follows the scroll), the code editor, diffs, the terminal, list
hover, rows on every render, streamed log lines beyond their existing faint fade, the tour's spotlight under reduced
motion, and anything that blocks input. Nothing waits for an animation: focus moves at once and every animation can be
interrupted. Known simplification: the Security Center's status filter keeps its own static underline, and the
settings segmented controls switch without a sliding indicator.

## Reduced motion

The OS setting or Settings → Reduce motion (`data-reduce-motion`) cuts every CSS animation and transition to 0.01 ms, so
nothing moves; script-driven motion (the toast FLIP, the admin list FLIP, panel slides, the page transition) checks
`prefersReducedMotion()` and does nothing. The colour field and the slide label have no animation at all then (a loop cut short
would stop on a dim frame), and the slide's thumb jumps to the end. The
pointer highlight is off. What remains is the end state. `e2e/motion.spec.ts` checks that dialogs, menus, toasts, the
palette and the tab indicator move by transform and opacity only, that focus lands in a dialog at once and Esc closes it
mid-animation, that the palette returns focus to its opener after its exit, that toasts pause on hover and focus, and
that with reduced motion no transform animation runs.
