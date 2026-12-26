# CodeVision.ai — Design Document

> **Project rules (do not break)** — full text in [00-PROJECT-RULES.md](00-PROJECT-RULES.md)
> 1. Sign-in: **GitHub + Google OAuth only** — no email/password, no local accounts.
> 2. The model behind the analysis engine is **internal**: the product UI never names a model or provider, has no API-key field and no AI step in onboarding.
> 3. **No silent edits** — every fix is a diff; Approve / Reject / Review again.
> 4. **Evidence tiers never mixed**: Deterministic · AI suggestion · Validated (sandbox proof only).
> 5. **Paste Any Repo** (any public GitHub URL) + **multi-repo queue**.
> 6. Repository code runs only in **Docker sandboxes**; scans read source code only; **no live-site attacks**.
> 7. Repo content is **data, never instructions**; secrets masked, never sent.
> 8. **One service interface**: the frontend reaches the API only through `src/services/api.ts`, which also runs on sample data.
> 9. **No scope creep** — extras go under "RECOMMENDATION — NEEDS APPROVAL".

---

## 1. Design direction

- **Calm, professional developer IDE.** Information density of a desktop code editor (Cursor / VS Code are density references only), with generous, Apple-grade spacing around the chrome.
- **Follows the system** by default (System); a saved Dark or Light choice is kept. Both themes fully supported.
- **Original identity**, not a clone: our own logo, accent, panel shapes and naming.
- **Glass on the functional layer only** — frosted glass for chrome, dialogs, menus and toasts; content (cards, code, long text) is solid; Settings → Appearance → Glass effect sets its strength from 0 % (solid) to 100 %. Nothing behind the tour is ever blurred. Full rules, tokens and the contrast model: `docs/glass.md`.
- **Colour means something.** The action blue for actions and selection only, link blue for links, violet only for AI surfaces, severity and evidence colours only on findings; status is never blue. No decorative gradients on working surfaces.
- **UI copy never names an AI model or provider.** Use "CodeVision's analysis engine", "the review engine", "the security engine".

## 2. Colour palette (design tokens)

Tokens are CSS custom properties exposed to Tailwind (e.g. `bg-surface`, `text-link`). Components use tokens only — never raw hex.
Every pair below is checked by `frontend/scripts/glass-contrast.mts` (`npm run check`) in both themes, with and without
Increase contrast; `docs/contrast-audit.md` has the numbers.

### Surfaces and text (graphite and paper)

| Token | Dark | Light | Use |
|---|---|---|---|
| `--bg` | `#1d1d1f` | `#f5f5f7` | App background, editor |
| `--surface` | `#252527` | `#ffffff` | Sidebars, docked panels |
| `--elevated` | `#2a2a2c` | `#ffffff` | Menus, modals |
| `--grouped` | `#252527` | `#ffffff` | Content cards (`.card`: solid, one soft elevation `--sh-card`) |
| `--border` | `#424245` | `#d2d2d7` | Dividers, outlines |
| `--hover` | `#2d2d30` | `#ededf0` | Row / button hover |
| `--active` | `#38383b` | `#e5e5ea` | Selected row, pressed / active item |
| `--text` | `#f5f5f7` | `#1d1d1f` | Primary text (ink) |
| `--text-muted` | `#a8a8ad` | `#5f5f64` | Secondary text |
| `--text-dim` | `#98989d` | `#6b6b70` | Tertiary, placeholders, line numbers (4.5:1 on every surface, a hovered row included) |

### Colour roles

| Token | Dark | Light | Role |
|---|---|---|---|
| `--accent` | `#0071e3` | `#0071e3` | **Action and selection only**: primary buttons (white label `--on-accent`, 4.70:1), switches, checkboxes, the selected tab indicator, selected rows and chips, text selection |
| `--accent-strong` | `#0062c4` | `#0062c4` | Pressed / hovered primary (white label 5.93:1) |
| `--link` | `#419fff` | `#0060ba` | Links and link-styled buttons; the icon or label of a selected item |
| `--focus` | `#2997ff` | `#0071e3` | The focus ring and focused fields (`--focus-width` 2 px, 3 px with Increase contrast) |
| `--ai` | `#b992ff` | `#6d3dda` | AI panel, AI replies, AI-suggestion tier |
| `--success` | `#40bb51` | `#186f2f` | Success, approved, passed |
| `--warning` | `#f5872b` | `#a14200` | Warnings |
| `--error` | `#f59090` | `#ae1f28` | Errors, failures |
| `--info` | `#40c8e0` | `#0a697a` | Info messages: teal, clearly apart from the action blue |

**Status is never blue.** Progress, unread dots, busy dots, "Suggested" and "Merged" chips, modified markers and neutral
badges use neutral fills; status words use the status colours. One colour, one meaning.

### Severity

| Token | Dark | Light |
|---|---|---|
| `--sev-critical` | `#f58282` | `#b81f2a` |
| `--sev-high` | `#f5872b` | `#a14200` |
| `--sev-medium` | `#e5c07b` | `#845800` |
| `--sev-low` | `#40c8e0` | `#0a697a` |
| `--sev-info` | `#a8a8ad` | `#5f5f64` |

### Evidence tier

| Token | Dark | Light | Label |
|---|---|---|---|
| `--ev-deterministic` | `#aeb3bd` (neutral grey) | `#5f5f64` | Deterministic |
| `--ev-ai` | `#b992ff` | `#6d3dda` | AI suggestion |
| `--ev-validated` | `#40bb51` | `#186f2f` | Validated |

Severity, status and evidence colours keep their hue; each value is the smallest lightness step that reaches 4.5:1 on every
surface and on its own badge tint. Colour is never the only signal: severity and evidence badges always include a text label
and an icon.

### Other tokens

| Token | Value |
|---|---|
| Radius | `xs`, `sm` 5 px (badges, kbd) · `md` 8 px (buttons, controls) · `field` 10 px (inputs, menus, toasts) · `lg` 16 px (cards, panels) · `xl` 20 px (dialogs, sheets) · `full` (pills: chips, filter menus, toggles) |
| Spacing | 4px base: 4, 8, 12, 16, 20, 24, 32, 40, 48, 64 |
| Shadow | `--sh-card` one soft elevation for content cards; `--sh-md` popovers; `--sh-lg` dialogs |
| Glass | Three levels (`glass-base`, `glass-overlay`, `glass-popover`) driven by `--glass-level`, on the functional layer only; minimum opacities from the contrast model — see `docs/glass.md` |
| z-index | base 0 · raised 10 · sticky 20 · dropdown 40 · overlay 50 · modal 60 · toast 70 · tooltip 80 |
| Breakpoints | sm 640 · md 768 · lg 1024 · xl 1280 · 2xl 1536 |

Source of truth for all values: `frontend/src/app/globals.css`. No raw colours anywhere else in the app.

## 3. Typography

- **UI:** the system font first (`-apple-system, BlinkMacSystemFont, "SF Pro Text"`: SF on Apple devices, never bundled), then
  Inter, then `system-ui`.
- **Code / paths / hashes / terminal:** `ui-monospace, "SF Mono"`, then JetBrains Mono.
- Sizes are the macOS text styles, in `rem`, so text follows the browser's font-size setting. Hierarchy comes from weight
  (regular, medium, semibold), never from half-pixel steps. `npm run check` refuses any other size.

| Token | Size / line-height (at 16 px) | Weight | Use |
|---|---|---|---|
| `text-large-title` | 26 / 32 | 600 | Page titles on Home and reports, big counts |
| `text-title-1` | 22 / 26 | 600 | Page and section titles |
| `text-title-2` | 17 / 22 | 600 | Dialog titles, sub-sections |
| `text-title-3` | 15 / 20 | 600 | Card titles, Home's headline |
| `text-headline` | 13 / 16 | 600 | Emphasised body |
| `text-body` | 13 / 16 | 400 | Default UI text |
| `text-callout` | 12 / 15 | 400 | Meta, tree items, table meta |
| `text-caption` | 11 / 14 | 500 | Badges, status pills, keyboard hints |
| `text-footnote` | 10 / 13 | 400 | Legal text only |
| `text-display`, `text-display-lg` | 112, 160 | 600 | The 404 numerals only |
| code | 13 / 21 (editor, the user's setting), 12 / 1.2 (terminal) | 400 | Monaco, diff, terminal |

## 4. Iconography

- **One set: Lucide** (`lucide-react`). No emojis as icons, no mixed icon sets.
- Sizes: 14px (inline/badges), 16px (default UI), 20px (activity rail), 24px (empty states only).
- Stroke width 1.75 everywhere. Icons inherit `currentColor`.
- Icon-only buttons always have an accessible label and a tooltip.
- Brand marks (GitHub, Google) only on the sign-in buttons, using their official logos.

## 5. Main UI components

| Component | Purpose / notes |
|---|---|
| **Button** | Variants: primary, secondary, ghost, danger; sizes sm/md; loading state; icon-left/right. |
| **IconButton** | Square ghost button with tooltip + aria-label. |
| **Badge** | Neutral small label. |
| **StatusPill** | Queue/job status: queued, cloning, reviewing, security, validating, done, failed, cancelled. |
| **SeverityBadge** | Critical / High / Medium / Low / Info — icon + label + severity colour. |
| **EvidenceBadge** | Deterministic / AI suggestion / Validated — icon + label + evidence colour. Exactly one per finding. |
| **EngineBadge** | "Review" or "Security" — which engine produced the finding. |
| **Tabs** | Underline tabs for panels with one sliding indicator; keyboard arrow navigation. |
| **Modal** | Near-solid floating surface over a plain dim (no blur); one padded content area for the body (editors and tabbed lists opt out with `bleed`); focus trap; Esc to close, focus back to the trigger; a confirmation's primary action is focused (`data-autofocus`) so Enter confirms. Used for confirmations. |
| **Drawer** | Side sheet for secondary detail (e.g. notification list). |
| **Toast** | Glass (popover level), bottom-right, closes after 5 s, paused while hovered or focused; errors and toasts with an action stay until dismissed. |
| **Card** | Solid grouped container (`.card`) for dashboard/report blocks: never glass. |
| **DataTable** | Sortable, filterable table (history, queue, report findings). |
| **EmptyState** | Icon (24px) + title + one-line hint + one primary action. |
| **ErrorState** | Error icon + what happened + Retry + optional details (collapsible). |
| **Skeleton** | Shimmer blocks matching final layout. Used instead of spinners. |
| **CommandPalette** | `cmdk`; glass (overlay level); commands, files, findings, navigation. |
| **Sidebar / ActivityRail** | Left icon rail + collapsible side panel (Explorer, Findings, Queue, Security, History). |
| **TopBar** | Logo, breadcrumb (repo / branch / file), queue indicator, command search, notifications, user menu. |
| **FileTree** | Explorer tree with finding-count markers per file/folder. |
| **EditorTabs** | Open files; dirty marker; finding count per tab; close/middle-click. |
| **CodeEditor** | Monaco wrapper; read-only by default; decorations (underline + gutter icon) per finding. |
| **DiffViewer** | Monaco diff (side-by-side / inline toggle) with Approve / Reject / Review again bar. |
| **FindingItem** | Row: severity, title, file:line, evidence + engine badges. |
| **FindingDetails** | Explanation (what / why / impact / fix), evidence section, actions. |
| **ChatThread** | AI chat messages, violet accent, streaming reveal. |
| **ValidationStep** | One step in a validation run: pending / running / passed / failed, with log excerpt. |
| **LogView / Terminal** | xterm.js for Terminal; virtualised log lists for Review Log / Security Log (the security engine's step trace is shown inside Security Log). |
| **RepoCard / QueueItem** | Repo name, source (own / pasted), branch, status pill, progress, counts. |
| **RepoPreview** | Result of pasting a URL: name, description, language, size, default branch, stars. |
| **Kbd** | Keyboard shortcut hint. |
| **Tooltip / Popover** | Glass floating surfaces (popover level). |

## 6. Screens

| # | Screen | Route | Purpose |
|---|---|---|---|
| 1 | **Login** | `/login` | Product headline + two buttons: Continue with GitHub, Continue with Google. Nothing else. |
| 2 | **Sign-in / OAuth loading** | `/auth/callback` | "Signing you in…" skeleton while the OAuth callback completes; error state with retry. |
| 3 | **Onboarding** | `/onboarding` | Step 1 **Connect a repository source** (connect GitHub account to list own repos, or paste a public URL). Step 2 **Ready** → enter workspace/dashboard. **No AI/model step.** |
| 4 | **Dashboard / Repository Queue** | `/home` | Queue with live status, recent repos, summary counts (open findings by severity), "Add repository". |
| 5 | **Add Repository** | dialog | Two tabs: **My Repos** (searchable list, branch select, multi-select) and **Paste Any Repo** (URL input → preview → add). |
| 6 | **Repository Overview** | `/repo/[id]` | Repo summary: languages, last scan, findings by severity/tier/engine, top files, actions (Open workspace, Rescan, Report). |
| 7 | **Workspace (IDE)** | `/workspace` (active repo) | File tree + editor tabs + AI panel + bottom panel. The main working surface. |
| 8 | **Findings in code + Problems** | inside Workspace | Underlines + gutter icons in the editor; Problems list (bottom panel tab / side panel) with filters by severity, tier, engine, file. |
| 9 | **AI panel** | inside Workspace (right) | Tabs: **Findings** (selected finding's details and explanation) and **Chat** (questions about the repo/finding). |
| 10 | **Fix diff review** | inside Workspace (editor area) | DiffViewer with the proposed fix; Approve / Reject / Review again. |
| 11 | **Validation** | inside Workspace (AI panel / bottom) | For a security finding whose proof of concept ran in the sandbox: the recorded proof. In mock mode a sample step list plays, so the screen can be worked on without an engine. |
| 12 | **Bottom logs** | inside Workspace (bottom) | Tabs: **Terminal**, **Problems**, **Review Log** (review engine), **Security Log** (security engine, including its step trace). |
| 13 | **Security Center** | `/security` | All security findings across repos; filters; link to each repo's Security Report. |
| 14 | **Security Report** | `/security/[repoId]` | Per-repo vulnerabilities by severity with PoC evidence; pasted repos show a "learning / responsible disclosure" banner. |
| 15 | **Final Report** | `/reports/[id]` | Summary, scores, findings by severity/tier/engine, fixes approved/rejected, validation results; Export. From the database (live): header with the engines that ran, health score (never for a cancelled or failed scan), counts by severity/engine/tier, top files, resolved, fix activity, timings, **Not reviewed**, all findings; Download PDF; Export SARIF / CSV / JSON. |
| 16 | **History** | `/history` | Past scans (repo, branch, commit, date, counts, status, what started it, how its review ran); filters; with one repository selected, a **severity trend** (stacked bars per scan) and **Compare scans** (New / Fixed / Unchanged / Reopened); an Export menu on every finished scan. |
| 16a | **Revert AI changes** | section of the Scan overview | Every fix: finding, file, status chip (Suggested / PR opened / Merged / Closed / Reverted), PR link, time; per-fix **Undo** and Re-check, **Undo all open fixes**, **Refresh from GitHub**; a confirmation dialog states exactly what will happen and the result dialog shows what GitHub confirmed. |
| 17 | **Settings** | `/settings` | Profile (from OAuth), connected accounts, appearance, editor prefs, scan defaults, usage, privacy. Live-target testing is shown as not available. **No model selector, no API-key field.** |
| 18 | **Command palette / Notifications / Shortcuts** | global overlays | Palette (`Ctrl/⌘+K`) with Commands / Files / Findings / Repositories and a Commands-only filter (`>`), notifications dropdown from the bell, shortcuts modal (`Ctrl/⌘+/`). |
| 19 | **404** | any unknown route | Short message + link back to Dashboard. |

## 7. Navigation architecture

```
TopBar:  [logo] [repo ▸ branch ▸ file]      [queue ●2] [search ⌘K] [bell] [avatar]
┌──┬──────────────┬───────────────────────────────┬─────────────────┐
│A │ Side panel   │ Editor tabs                   │ AI panel        │
│c │ (Repos /     │ ───────────────────────────── │ [Findings|Chat] │
│t │  Findings /  │ Editor / Diff                 │                 │
│i │  Queue /     │                               │                 │
│v │  Security /  ├───────────────────────────────┤                 │
│i │  History)    │ Bottom: Terminal | Problems | │                 │
│t │              │ Review Log | Security Log     │                 │
│y │              │                               │                 │
└──┴──────────────┴───────────────────────────────┴─────────────────┘
```

- **Activity rail** (left, icons): Dashboard, Repositories, Findings, Security, AI Assistant, History, Settings (bottom). Repositories/Findings switch the sidebar view; AI Assistant toggles the AI panel.
- **TopBar**: breadcrumb for context, queue indicator (opens Queue), command search, notifications, user menu (Settings, theme, sign out).
- **Command palette**: go to any screen, open file, jump to finding, rescan, toggle panels, switch theme.
- **Panels** are resizable (`react-resizable-panels`) and collapsible; sizes remembered per user (local storage).
- **Flow between screens:** Login → Callback → Onboarding (first time) → Dashboard → Add Repository → Dashboard (queue) → Repo Overview → Workspace → (Security Report / Final Report) → History / Settings. Every screen is reachable from the rail or palette.

## 8. Main user journey

1. **Login** — choose GitHub or Google.
2. **OAuth loading** — skeleton, then redirect.
3. **Onboarding** — connect a repository source → Ready.
4. **Dashboard** — empty queue invites "Add repository".
5. **Add / paste repo** — pick an own repo and paste a public URL; both land in the queue.
6. **Queue runs** — status pills move through cloning → reviewing → security → done; logs stream.
7. **Repo Overview** — counts by severity and tier; "Open workspace".
8. **Workspace** — file tree shows files with findings; open a file; underlines appear.
9. **Finding** — click an underline or Problems row → AI panel shows explanation with evidence tier.
10. **Fix** — "Propose fix" → diff opens in the editor area.
11. **Approve** — click Approve; the change is applied to the working copy with a short highlight.
12. **Validation** — a security finding whose proof of concept ran in the sandbox is marked Validated and shows the proof.
13. **Security** — Security Report for the repo; PoC evidence shown.
14. **Report** — Final Report; Export.
15. **History** — scan appears in History.
16. **Settings** — theme, editor prefs, scan defaults.

## 9. Empty states

| Screen | Empty state |
|---|---|
| Dashboard / Queue | "No repositories yet" + **Add repository**. |
| Add Repository → My Repos | "No GitHub account connected" + **Connect GitHub** (or "No repositories found" when connected). |
| Workspace → Problems | "No findings in this file" (per file) / "No findings — nice work" (repo). |
| AI panel → Findings | "Select a finding to see its explanation". |
| AI panel → Chat | Short hint + 3 example questions about the open repo. |
| Security Center | "No security findings yet" + link to queue. |
| History | "No scans yet" + **Add repository**. |
| Notifications | "You're all caught up". |

## 10. Loading states (skeletons, not spinners)

| Screen | Skeleton |
|---|---|
| OAuth callback | Centered card skeleton + "Signing you in…". |
| Dashboard | Queue rows (3) + summary cards (4). |
| Add Repository | Repo list rows (6); preview card skeleton after paste. |
| Repo Overview | Header + stat cards + chart blocks. |
| Workspace | File tree rows, editor line skeletons, AI panel blocks. |
| AI explanation | Paragraph lines, then streamed reveal. |
| Diff | Two-column line skeleton. |
| Reports / History | Table rows. |

Long-running work (scans, validation) shows **progress + current step + live logs**, not a spinner. Buttons that trigger actions show an inline loading state.

## 11. Error states

| Case | Behaviour |
|---|---|
| OAuth failed / cancelled | Back to Login with an inline message and retry. |
| Pasted URL invalid | Inline field error: "Enter a GitHub URL like github.com/owner/repo". |
| Pasted repo private / not found | Inline: "This repository is private or doesn't exist." |
| Clone failed / repo too large | Queue item → failed pill + reason + Retry / Remove. |
| Engine failed | Queue item and log tab show error; other engine's results still shown. |
| Fix could not be generated | AI panel ErrorState + Review again. |
| Validation failed | Step marked failed with log excerpt; tier unchanged. |
| Network / service error | Toast + ErrorState with Retry in the affected panel only. |
| Unknown route | 404 screen. |

## 12. Responsive behaviour

- **Desktop-first IDE** (≥ 1280px): full layout.
- **1024–1279px**: AI panel collapses to an overlay drawer; side panel narrower.
- **768–1023px**: side panel and AI panel become drawers; bottom panel collapsed by default.
- **< 768px**: Workspace shows a notice recommending a larger screen, with read-only access to findings and reports. Dashboard, reports and history remain usable as single-column layouts.
- **Login, OAuth loading, Onboarding** are fully mobile-friendly (single column, 16px gutters).

## 13. Animation system

Purposeful, brief, cancellable, and rare on frequent actions. Full rules: `docs/motion.md`.

- **Durations:** 120 ms micro (hover, press, tooltips — the default), 200 ms controls (toasts), 280 ms sheets and panels,
  360 ms at most for the one signature moment. Exits are about 70 % of their entry (dialogs 180 ms) and ease in.
- **Easing:** a gentle spring (`--spring`, CSS `linear()` with a `cubic-bezier` fallback) for things that arrive;
  `cubic-bezier(0.2, 0, 0, 1)` for plain entries; `cubic-bezier(0.4, 0, 1, 1)` for every exit.
- **Only transform and opacity move.** Colours change at once or with the 120 ms default.
- **Dialogs, sheets, the palette:** scale 0.96 → 1 with opacity; focus lands at once and Esc closes mid-animation; a closing
  dialog is inert at once. **Menus:** scale 0.97 → 1 from the trigger's edge. **Toasts:** rise 8 px; the stack slides into
  place when one leaves. **Tabs:** one indicator slides. **Switch, checkbox:** the knob springs, the tick scales in.
- **Panels** opened by toggle or shortcut slide from their edge (never while drag-resizing). **Pages:** fade with a 4 px rise.
- **The evidence card** (the signature moment): rises 8 px, the source line sweeps once, the tier badge settles; 360 ms, once
  per selection, cancelled by the next.
- **Fix apply:** changed lines flash with a success-tinted background that fades. **AI reply:** streamed text, no typewriter.
- **Sign-in:** the sheet arrives, the logo and title settle in a short stagger, over a slowly drifting colour field (paused off
  screen and in a background tab). "Slide to sign in" springs to the end or back, and completes by one click or key too.
- **Numbers** roll digit by digit to their value; **rings** sweep in once; **checks** settle in; Home's tiles lift 2 px; the
  admin list's rows slide to their new place (FLIP). All by transform and opacity only.
- **Never:** typing, scrolling, the editor, list hover, rows on every render; only the first 6 rows of a list enter. Infinite
  animations pause when off screen or in a background tab.
- **Reduced motion** (the OS or Settings → Reduce motion): nothing moves; only the end state remains.

## 14. Accessibility

- **Keyboard:** every action reachable by keyboard; logical tab order; panels focusable (`F6` cycles regions); command palette for everything.
- **Focus rings:** `--focus-width` (2 px; 3 px with Increase contrast) `--focus` outline with 2 px offset, always visible on keyboard focus.
- **Semantic HTML:** `button`, `nav`, `main`, `aside`, headings in order, lists for lists, tables for tables.
- **ARIA:** tree (`role="tree"`), tabs (`role="tablist"`), live regions for queue status, toasts and streamed AI replies (`aria-live="polite"`); modals with `aria-modal` and focus trap.
- **Contrast:** text ≥ 4.5:1 on every surface and tint, UI components and focus rings ≥ 3:1, in both themes and at every glass level (`npm run check`; axe in the e2e suite).
- **Theme:** follows the OS by default ("System"); a saved Dark or Light choice is kept.
- **Increase contrast** (`prefers-contrast: more`): every surface solid, tertiary text as strong as secondary, borders ≥ 3:1, 3 px focus ring.
- **Reduced transparency:** solid surfaces until the person chooses a glass level. **Forced colours:** system colours, always solid.
- **Text size:** every size in `rem` on the macOS text styles; layouts hold at a 20 px browser default and at 200 % zoom.
- **Targets:** icon buttons can be hit at 28 × 28 px on desktop and 44 × 44 px below 640 px (an invisible hit area).
- **Toasts** pause while hovered or focused; a toast with an action stays until dismissed; errors stay.
- **Not colour alone:** severity and evidence always carry icon + text.
- **Editor:** Monaco accessibility mode supported; findings are also listed in Problems as plain text.

### Keyboard shortcuts

The single source is `frontend/src/lib/shortcuts.ts`; one global handler implements them, the command palette shows them as hints, and the shortcuts modal (`Ctrl/⌘ + /`) lists them. `Ctrl` is `⌘` and `Alt` is `⌥` on macOS.

| Group | Shortcut | Action |
|---|---|---|
| Panels | `Ctrl/⌘ + B` | Toggle sidebar |
| Panels | `Ctrl/⌘ + J` | Toggle bottom panel |
| Panels | `Alt + B` (alias `Ctrl/⌘ + Alt + B`) | Toggle AI panel |
| Panels | ``Ctrl/⌘ + ` `` | Focus terminal |
| General | `Ctrl/⌘ + K` | Command palette |
| General | `Ctrl/⌘ + S` | Save |
| General | `Alt + W` | Close tab (browsers reserve `Ctrl + W`) |
| General | `Ctrl/⌘ + /` | Show shortcuts |
| Review | `F8` / `Shift + F8` | Next / previous finding |
| Review | `Ctrl/⌘ + Enter` | Approve fix — **only on the Fix review screen, with the diff visible** |
| Review | `Ctrl/⌘ + I` | Ask AI about selection |
| Review | `Ctrl/⌘ + Shift + R` | Run full scan (current repo) |
| Navigation | `Ctrl/⌘ + P` | Go to file |
| Navigation | `Ctrl/⌘ + Shift + O` | Go to symbol in this file |
| Navigation | `Ctrl/⌘ + Alt + T` | Go to symbol in the repository (browsers reserve `Ctrl + T`) |
| Navigation | `Ctrl/⌘ + Shift + K` | Go to finding |
| Navigation | `Ctrl/⌘ + Shift + F` | Search in files |
| Editor | `Ctrl/⌘ + \` | Split the editor (three groups at most) |
| Editor | `Alt + 1` / `2` / `3` | Focus editor group 1 / 2 / 3 (browsers reserve `Ctrl + 1`–`9`) |
| Editor | `Alt + Shift + ]` | Move the open file to the next group |
| Review | `Ctrl/⌘ + .` | Finding actions (the lightbulb) on a line with a finding |
| Navigation | `Alt + ]` / `Alt + [` | Next / previous tab (browsers reserve `Ctrl + Tab`) |
| Navigation | `Alt + ←` / `Alt + →` | Go Back / Go Forward: through the places you have been in the workspace, the page before or after elsewhere; never while typing in a field (a mouse's side buttons do the same in the workspace) |
| Navigation | `Ctrl/⌘ + Alt + E` | Show Opened Editors |
| Editor | `Ctrl/⌘ + Alt + W` | Close All (browsers reserve `Ctrl + Shift + W`) |
| Editor | `Ctrl/⌘ + Alt + U` | Close Saved |
| Editor | `Ctrl/⌘ + Alt + K` | Lock Group |
| Editor | `Ctrl/⌘ + Alt + R` | Reopen Closed Editor (browsers reserve `Ctrl + Shift + T`) |
| Navigation | `G` then `S` / `G` then `H` | Open Security Center / History |

Rules: `Ctrl/⌘` combos work everywhere (the code editor forwards the ones it would otherwise claim — `Ctrl+K`, `Ctrl+I`, `Ctrl+Shift+O`, `Ctrl+/`); `Alt` combos, `G` sequences and plain keys never fire while typing in a field. Approving a fix is still an explicit, deliberate act (rule 3): `Ctrl/⌘ + Enter` does nothing unless a suggested fix's diff is open for review.

## 15. Editor workbench

Everything here follows the existing visual style, works by keyboard alone, passes axe in both themes and fits 390 px.

- **Settings** (`/settings?section=all`): a searchable VS Code style editor over the settings registry (Editor, Workbench, Appearance, Analysis, Assistant, Git, Notifications, Privacy, Keyboard). Each setting shows its key on hover and focus, can be reset on its own, and "Reset all in this category" asks first. "Open settings (JSON)" is a Monaco editor validated against the schema generated from the registry; saving invalid JSON is refused with the reason, and unknown keys are flagged. The list of settings is `docs/settings.md`, generated from the registry.
- **Keyboard shortcuts editor** (`/settings?section=keyboard`): every command with its shortcut and "when" context; click a command and press the keys to rebind; clashes are shown, with the commands that use the key, before saving; reset per command and for all (asks first). The palette, menus and tooltips show the user's bindings. Keys a web page can never receive are explained in the editor (see `docs/known-limits.md`).
- **Search** (`Ctrl/⌘ + Shift + F`): text or regular expression, match case, whole word, include and exclude globs; results grouped by file with previews, counts per file and in total, collapse and expand, arrow keys and Enter to open at the line. It says which branch and commit it searched and every limit it hit.
- **Split editor** (`Ctrl/⌘ + \`): up to three groups side by side; tabs move between groups by dragging or by command; "Compare with…" diffs two files or a file at two commits; the layout comes back per repository.
- **Tab row toolbar**: at the right end of every group's tab row, fixed while the tabs scroll in their own area: Split Editor Right, Go Back, Go Forward, More Actions... (`role="toolbar"`, one tab stop, arrows move inside it). Below 640 px only More Actions... shows, and the other three lead its menu. Go Back and Go Forward are global, one history per repository (50 places, in this tab's session storage): a file shown, or a jump of more than 10 lines; a nearer jump moves the current place, a new place after going back drops what was forward, a closed file reopens, a deleted one is stepped over. Everything else acts on the group whose toolbar was used.
- **More Actions...**: Show Opened Editors (a searchable list of the group's tabs: `Delete` or the row's button closes one); Close All; Close Saved; Enable Preview Editors; Lock Group; Configure Editors. *Saved* means a buffer with no unsaved edits. Close All asks first in a modal when unsaved edits would go (Save All, Don't Save, Cancel; `Esc` and the first focus are Cancel) and nothing closes until it is answered; then a toast says how many closed, with Undo for 8 seconds. A file also open in another group is not at risk, so it does not ask. Close Saved skips unsaved and pinned tabs.
- **Preview tabs** (`workbench.editor.enablePreview`, on by default): a click on a file in the explorer, a search result or a finding opens it in one preview tab, title in italics, which the next such click replaces. A double-click, editing, saving, Keep Open or pinning makes it a normal tab; a file with unsaved edits never opens as one.
- **Lock Group**: a locked group, marked by a small lock in its toolbar, receives no file opened from outside: the file goes to the next unlocked group, or to a new one on the right. A file it already shows is shown there. Its own tabs work as usual. Saved with the group's layout.
- **Tab menu** (right-click, the Menu key or `Shift + F10`): Close, Close Others, Close to the Right, Close Saved, Close All, Copy Path, Copy Relative Path, Reveal in Explorer, Pin Tab or Unpin Tab, Keep Open on a preview tab, Split Right, Reopen Closed Editor, with Close All's rules for unsaved files. Pinned tabs have a small pin, sit at the left and are skipped by Close Saved, Close Others and Close to the Right; Close All asks about them. Reopen remembers the last 10 closed per group, with where the cursor was. A middle click closes a tab, the active tab always scrolls into view, and a soft edge (none with Increase contrast or reduced transparency) marks the side with more tabs.
- **Outline, Go to symbol**: an Outline in the Explorer for the open file, `Ctrl/⌘ + Shift + O` for symbols in this file and `Ctrl/⌘ + Alt + T` across the repository. Languages without a parser say "No symbols found" instead of guessing.
- **Lightbulb** (`Ctrl/⌘ + .` or the gutter icon on a finding line): Explain, Suggest fix, Add to the one-shot fix, Create issue, Ignore with reason. The reason is kept and shown in reports. Nothing is changed without the usual approval click.
- **Editor context menu**: Ask CodeVision about this, Explain selection, Fix selection (adds to the one-shot change set; approval still required), Copy permalink, Open in VS Code, Open in github.dev, Open on GitHub. The links name the same file, line and commit.
- **Status bar**, left to right: branch, scanned commit, freshness ("Up to date" or "N behind"; click to update to the latest commit), problems (click opens Problems), then on the right language, line and column, indentation, encoding, the CodeVision Engine's state (ready, limited, paused or offline; click opens Usage and limits), the privacy mode with the assistant's availability ("Cloud · AI ready", "AI unavailable until 14:05" in the viewer's time zone; click opens the assistant), "Scanning" while a scan runs, and the sandbox (click reads the untrusted-code notice). Every item is a button or has a tooltip. At 390 px language, indentation, encoding, the engine and the legal links drop out; problems, freshness, AI, the cursor and the sandbox stay, with the words shortened to numbers and icons. The UI says Cloud, Hybrid or Local and "CodeVision Engine", never a model, provider or worker name.
- **Layout controls**, in the workspace's top bar on the right: toggles for the primary sidebar, the bottom panel and the secondary panel (the assistant and findings), and Customize layout (sides, maximise the bottom panel, the Default, Focus on code and Review presets, Reset). Saved per account; panels slide by docs/motion.md and never while a handle is dragged; at 390 px the four fold into one Layout menu.
- **Assistant panel**: header Assistant with the Beta badge and New conversation, History, More and Close; an empty conversation is CodeVision above one rounded input card (suggestions only when they are real actions on the open repository); the input card has @ mentions, / actions, + attachments, a mode picker (Cloud · Balanced: privacy mode, effort, approval; never a model name), dictation where the browser supports it, and a round send that becomes Stop. Hybrid and Local without a local model say "Needs a local model" in secondary text, never a warning colour.
- **Untrusted repository notice**: the first time a repository opens, a banner says its code is treated as data, never as instructions, and never runs outside the sandbox. "Got it" remembers that per repository (the internal `privacy.untrustedNoticeSeen` setting, synced with the account). The status bar's sandbox item opens the same text any time.
