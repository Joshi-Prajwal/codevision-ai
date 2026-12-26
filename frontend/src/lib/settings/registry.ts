// The settings registry: every user setting in one list. The settings editor, the settings JSON (its schema), the API's
// validation (backend/app/settings_registry.json, generated from this file) and docs/settings.md are all built from it,
// so adding a setting means adding one entry here and running `npm run settings:sync` (`npm run check` fails until the
// generated copies match). Keys are VS Code style: `category.name`.
//
// Pure data and small pure functions only, with relative imports: Node runs this file directly (scripts/settings.mts).

export type SettingCategory = "Editor" | "Workbench" | "Appearance" | "Analysis" | "Assistant" | "Git" | "Notifications" | "Privacy" | "Keyboard";

export const CATEGORIES: SettingCategory[] = ["Editor", "Workbench", "Appearance", "Analysis", "Assistant", "Git", "Notifications", "Privacy", "Keyboard"];

/** user: one value for the account. repository: a map from "owner/name" to a value. */
export type SettingScope = "user" | "repository";

interface Base {
  key: string;
  category: SettingCategory;
  title: string;
  description: string;
  scope: SettingScope;
  /** Kept for the account but not edited in the settings editor or the JSON (state such as "the tour was seen"), or
   * edited by its own screen (keyboard shortcuts). Still validated. */
  internal?: true;
  /** Turning it on needs an explicit confirmation (shown before the value changes). */
  confirmOn?: string;
}

export type SettingDef =
  | (Base & { type: "boolean"; default: boolean })
  | (Base & { type: "enum"; default: string; values: readonly string[]; labels?: Readonly<Record<string, string>> })
  | (Base & { type: "integer"; default: number; min: number; max: number; /** Only these values (a slider's steps); the range still applies. */ oneOf?: readonly number[] })
  | (Base & { type: "string"; default: string; maxLength: number; pattern?: string })
  | (Base & { type: "enumList"; default: readonly string[]; values: readonly string[]; labels?: Readonly<Record<string, string>>; minItems: number })
  | (Base & { type: "stringList"; default: readonly string[]; maxItems: number; maxLength: number })
  | (Base & { type: "pathMap"; default: Readonly<Record<string, string>>; maxItems: number; maxLength: number })
  | (Base & { type: "keybindings"; default: readonly KeyBinding[] });

/** A user's rebinding of one command (Part: keyboard shortcuts). `keys` empty: the command has no shortcut. */
export interface KeyBinding {
  command: string;
  keys: string;
}

const user = "user" as const;

export const REGISTRY = [
  // ── Editor ──
  { key: "editor.fontFamily", category: "Editor", scope: user, type: "enum", default: "jetbrains", values: ["jetbrains", "system"], labels: { jetbrains: "JetBrains Mono", system: "System monospace" }, title: "Font family", description: "The code font in the editor, diffs and logs." },
  { key: "editor.fontSize", category: "Editor", scope: user, type: "integer", default: 13, min: 11, max: 18, title: "Font size", description: "Code font size in pixels; the line height follows it." },
  { key: "editor.fontLigatures", category: "Editor", scope: user, type: "boolean", default: false, title: "Font ligatures", description: "Join character pairs such as => and != into ligatures where the font has them." },
  { key: "editor.wordWrap", category: "Editor", scope: user, type: "enum", default: "off", values: ["off", "on"], labels: { off: "Off", on: "Wrap at the editor's width" }, title: "Word wrap", description: "Wrap long lines at the editor's width instead of scrolling sideways." },
  { key: "editor.minimap.enabled", category: "Editor", scope: user, type: "boolean", default: true, title: "Minimap", description: "Show the minimap: a small overview of the file at the editor's right edge." },
  { key: "editor.lineNumbers", category: "Editor", scope: user, type: "enum", default: "on", values: ["on", "off", "relative"], labels: { on: "On", off: "Off", relative: "Relative to the cursor" }, title: "Line numbers", description: "Line numbers in the editor's gutter." },
  { key: "editor.renderWhitespace", category: "Editor", scope: user, type: "enum", default: "selection", values: ["none", "boundary", "selection", "trailing", "all"], labels: { none: "None", boundary: "Between words (not single spaces)", selection: "In the selection", trailing: "Trailing only", all: "All" }, title: "Render whitespace", description: "When to draw spaces and tabs as visible marks." },
  { key: "editor.tabSize", category: "Editor", scope: user, type: "integer", default: 4, min: 1, max: 8, title: "Tab size", description: "Columns one tab takes. Used when the file's own indentation can't be detected." },
  { key: "editor.insertSpaces", category: "Editor", scope: user, type: "boolean", default: true, title: "Insert spaces", description: "Pressing Tab inserts spaces. Used when the file's own indentation can't be detected." },
  { key: "editor.detectIndentation", category: "Editor", scope: user, type: "boolean", default: true, title: "Detect indentation", description: "Follow each file's own tab size and spaces or tabs, instead of the two settings above." },
  { key: "editor.cursorStyle", category: "Editor", scope: user, type: "enum", default: "line", values: ["line", "line-thin", "block", "block-outline", "underline", "underline-thin"], labels: { line: "Line", "line-thin": "Thin line", block: "Block", "block-outline": "Block outline", underline: "Underline", "underline-thin": "Thin underline" }, title: "Cursor style", description: "The shape of the text cursor." },
  { key: "editor.cursorBlinking", category: "Editor", scope: user, type: "enum", default: "blink", values: ["blink", "smooth", "phase", "expand", "solid"], labels: { blink: "Blink", smooth: "Smooth", phase: "Phase", expand: "Expand", solid: "Solid (no blinking)" }, title: "Cursor blinking", description: "How the text cursor blinks. Reduce motion turns blinking off." },
  { key: "editor.smoothScrolling", category: "Editor", scope: user, type: "boolean", default: true, title: "Smooth scrolling", description: "Animate scrolling in the editor. Reduce motion turns it off." },
  { key: "editor.stickyScroll.enabled", category: "Editor", scope: user, type: "boolean", default: false, title: "Sticky scroll", description: "Keep the enclosing function and class lines at the top of the editor while you scroll." },
  { key: "editor.bracketPairColorization.enabled", category: "Editor", scope: user, type: "boolean", default: true, title: "Bracket pair colours", description: "Colour matching brackets by nesting level." },
  { key: "workbench.editor.enablePreview", category: "Editor", scope: user, type: "boolean", default: true, title: "Preview editors", description: "One click on a file, a search result or a finding opens it in a preview tab, with its title in italics, that the next such click replaces. Double-clicking, editing, saving or Keep Open makes it a normal tab." },
  // ── Workbench ──
  { key: "workbench.breadcrumbs.enabled", category: "Workbench", scope: user, type: "boolean", default: true, title: "Breadcrumbs", description: "Show the file path and current symbol above the editor." },
  { key: "workbench.findings.autoOpen", category: "Workbench", scope: user, type: "boolean", default: true, title: "Open the findings panel on start", description: "Open the AI panel's findings when a repository with open findings is shown." },
  // ── Layout (the top bar's layout controls; saved per account) ──
  { key: "workbench.layout.sidebarVisible", category: "Workbench", scope: user, type: "boolean", default: true, title: "Primary sidebar", description: "Show the primary sidebar (explorer, search, source control, pull requests)." },
  { key: "workbench.layout.secondaryVisible", category: "Workbench", scope: user, type: "boolean", default: true, title: "Secondary panel", description: "Show the secondary panel (the assistant and findings)." },
  { key: "workbench.layout.panelVisible", category: "Workbench", scope: user, type: "boolean", default: false, title: "Bottom panel", description: "Show the bottom panel (problems, terminal, logs)." },
  { key: "workbench.layout.panelMaximized", category: "Workbench", scope: user, type: "boolean", default: false, title: "Maximise the bottom panel", description: "Give the bottom panel the editor's height while it is open." },
  { key: "workbench.layout.sidebarSide", category: "Workbench", scope: user, type: "enum", default: "left", values: ["left", "right"], labels: { left: "Left", right: "Right" }, title: "Primary sidebar side", description: "Which side of the editor the primary sidebar sits on." },
  { key: "workbench.layout.secondarySide", category: "Workbench", scope: user, type: "enum", default: "right", values: ["left", "right"], labels: { left: "Left", right: "Right" }, title: "Secondary panel side", description: "Which side of the editor the secondary panel sits on." },
  { key: "workbench.reopenLastRepository", category: "Workbench", scope: user, type: "boolean", default: true, title: "Reopen the last repository", description: "On start, show the repository you had open last time." },
  { key: "workbench.dateFormat", category: "Workbench", scope: user, type: "enum", default: "relative", values: ["relative", "absolute"], labels: { relative: "Relative (5 minutes ago)", absolute: "Absolute (2026-10-23 14:05)" }, title: "Date format", description: "How times are written in lists. Always in your local time zone." },
  { key: "workbench.tourDone", category: "Workbench", scope: user, type: "boolean", default: false, internal: true, title: "Guided tour seen", description: "The first-run tour was finished or skipped (Help → Take the tour replays it)." },
  // ── Appearance ──
  { key: "workbench.colorTheme", category: "Appearance", scope: user, type: "enum", default: "system", values: ["dark", "light", "system"], labels: { dark: "Dark", light: "Light", system: "System" }, title: "Colour theme", description: "System follows your operating system's light or dark appearance; Dark or Light keeps one." },
  { key: "workbench.glassEffect", category: "Appearance", scope: user, type: "integer", default: 40, min: 0, max: 100, oneOf: [0, 10, 20, 30, 40, 50, 70, 100], title: "Glass effect", description: "How strong the frosted-glass look of the shell, menus and dialogs is, from 0 % (fully solid) to 100 %. Code, diffs, the terminal and long text stay solid at every level. Reduced transparency and high contrast turn it off." },
  { key: "workbench.reduceMotion", category: "Appearance", scope: user, type: "boolean", default: false, title: "Reduce motion", description: "Turn off animations, as the operating system's reduced-motion setting does." },
  // ── Analysis ──
  { key: "analysis.defaultEngines", category: "Analysis", scope: user, type: "enumList", default: ["review", "security"], values: ["review", "security"], labels: { review: "Code review", security: "Security" }, minItems: 1, title: "Default scan engines", description: "The engines a new scan runs: the review engine, the security engine, or both." },
  { key: "analysis.severityToShow", category: "Analysis", scope: user, type: "enum", default: "info", values: ["info", "low", "medium", "high", "critical"], labels: { info: "All", low: "Low and above", medium: "Medium and above", high: "High and above", critical: "Critical only" }, title: "Severity to show", description: "The workspace shows findings at or above this severity. Reports always include everything." },
  { key: "analysis.rulePack", category: "Analysis", scope: user, type: "boolean", default: true, title: "Deterministic rule pack", description: "Run CodeVision's deterministic rules after the engines." },
  { key: "analysis.liveTargetTesting", category: "Analysis", scope: user, type: "boolean", default: false, confirmOn: "I own the live targets I scan, or have written permission to test them.", title: "Live target testing", description: "Let the security engine test a live URL of your own app. Off by default; turning it on needs your confirmation." },
  // ── Assistant ──
  { key: "assistant.enabled", category: "Assistant", scope: user, type: "boolean", default: true, title: "Chat assistant", description: "Show the chat assistant (Beta)." },
  { key: "assistant.autoModes", category: "Assistant", scope: user, type: "boolean", default: true, title: "Allow auto modes", description: "Let a session switch to Assisted auto or Full auto. Off keeps every session in Manual." },
  { key: "assistant.defaultApprovalMode", category: "Assistant", scope: user, type: "enum", default: "manual", values: ["manual", "assisted", "full"], labels: { manual: "Manual", assisted: "Assisted auto", full: "Full auto" }, title: "Default approval mode", description: "The mode a new session asks for. Anything above Manual still asks for your confirmation in that session; pull requests always wait for your click." },
  { key: "assistant.tokenBudget", category: "Assistant", scope: user, type: "integer", default: 30000, min: 2000, max: 200000, title: "Token budget per session", description: "Tokens one session may spend. The server's own ceiling applies when it is lower." },
  { key: "assistant.prCap", category: "Assistant", scope: user, type: "integer", default: 3, min: 1, max: 10, title: "Pull requests per session", description: "Pull requests one session may prepare. Each still waits for your approval click." },
  // ── Git ──
  { key: "git.defaultBranch", category: "Git", scope: user, type: "string", default: "main", maxLength: 200, pattern: "^[A-Za-z0-9._/-]+$", title: "Default branch to review", description: "Used when a pull request has no base set." },
  { key: "git.autoUpdateAfterMerge", category: "Git", scope: user, type: "boolean", default: true, title: "Update after a fix is merged", description: "Start \"Update to latest\" by itself when Refresh from GitHub sees a CodeVision fix merged." },
  { key: "git.pullRequestScans", category: "Git", scope: user, type: "stringList", default: [], maxItems: 200, maxLength: 300, title: "Scan pull requests", description: "Repositories whose pull requests are scanned automatically." },
  { key: "git.localClonePaths", category: "Git", scope: "repository", type: "pathMap", default: {}, maxItems: 200, maxLength: 500, title: "Local clone paths", description: "Where each repository is cloned on your computer, for Open in VS Code. Never sent to GitHub." },
  // ── Notifications ──
  { key: "notifications.scanCompleted", category: "Notifications", scope: user, type: "boolean", default: true, title: "Scan completed", description: "Notify when a scan finishes." },
  { key: "notifications.criticalFinding", category: "Notifications", scope: user, type: "boolean", default: true, title: "Critical finding", description: "Notify when a scan finds something critical." },
  { key: "notifications.validationDone", category: "Notifications", scope: user, type: "boolean", default: true, title: "Validation done", description: "Notify when a sandbox validation run finishes." },
  // ── Privacy ──
  { key: "privacy.defaultMode", category: "Privacy", scope: user, type: "enum", default: "cloud", values: ["cloud", "hybrid", "local"], labels: { cloud: "Cloud", hybrid: "Hybrid", local: "Local" }, title: "Default privacy mode", description: "Where code may be analysed for a new public repository. A private repository always asks." },
  { key: "privacy.cloudFallback", category: "Privacy", scope: user, type: "boolean", default: false, title: "Hybrid: allow cloud steps for private code", description: "In Hybrid mode, let the verifier and fix proposals send masked excerpts of a private repository to a service approved for private code." },
  { key: "privacy.untrustedNoticeSeen", category: "Privacy", scope: "repository", type: "stringList", default: [], maxItems: 200, maxLength: 80, internal: true, title: "Untrusted-code notice read for", description: "Repositories whose untrusted-code notice was dismissed. The status bar's Sandbox item shows the notice any time." },
  { key: "privacy.googleSignIn", category: "Privacy", scope: user, type: "boolean", default: true, internal: true, title: "Google sign-in", description: "Kept from earlier settings; sign-in methods are managed under Connections." },
  // ── Keyboard ──
  { key: "keyboard.bindings", category: "Keyboard", scope: user, type: "keybindings", default: [], internal: true, title: "Keyboard shortcuts", description: "Your rebindings, edited in the keyboard shortcuts editor." },
] as const satisfies readonly SettingDef[];

type Def = (typeof REGISTRY)[number];
type ValueOf<D> = D extends { type: "boolean" }
  ? boolean
  : D extends { type: "enum"; values: readonly (infer V)[] }
    ? V
    : D extends { type: "integer" }
      ? number
      : D extends { type: "string" }
        ? string
        : D extends { type: "enumList"; values: readonly (infer V)[] }
          ? V[]
          : D extends { type: "stringList" }
            ? string[]
            : D extends { type: "pathMap" }
              ? Record<string, string>
              : KeyBinding[];

/** Every setting's value, by key: `SettingValues["editor.fontSize"]` is a number, `["editor.lineNumbers"]` "on" | "off" | "relative". */
export type SettingValues = { [D in Def as D["key"]]: ValueOf<D> };
export type SettingKey = keyof SettingValues;

/** The registry's defaults (fresh copies: nothing shares the registry's arrays and objects). */
export const defaults = (): SettingValues => structuredClone(Object.fromEntries(REGISTRY.map((d) => [d.key, d.default]))) as SettingValues;

export const SETTING = Object.fromEntries(REGISTRY.map((d) => [d.key, d])) as Record<string, SettingDef | undefined> as Record<SettingKey, SettingDef> & Record<string, SettingDef | undefined>;

/** The keys the settings editor and the settings JSON show. */
export const EDITABLE: SettingDef[] = REGISTRY.filter((d: SettingDef) => !d.internal);

/** Settings saved before the registry used flat names: old name → new key (notify was one object of three booleans). */
export const RENAMED: Record<string, string> = {
  theme: "workbench.colorTheme",
  editorFont: "editor.fontFamily",
  editorFontSize: "editor.fontSize",
  reduceMotion: "workbench.reduceMotion",
  engines: "analysis.defaultEngines",
  minSeverity: "analysis.severityToShow",
  liveTargetTesting: "analysis.liveTargetTesting",
  defaultBranch: "git.defaultBranch",
  googleSignIn: "privacy.googleSignIn",
  prScanRepos: "git.pullRequestScans",
  rulePack: "analysis.rulePack",
  privacyMode: "privacy.defaultMode",
  cloudFallback: "privacy.cloudFallback",
  tourDone: "workbench.tourDone",
  assistantEnabled: "assistant.enabled",
  assistantAutoModes: "assistant.autoModes",
  autoUpdateAfterMerge: "git.autoUpdateAfterMerge",
};
const NOTIFY_KEYS: Record<string, string> = { scanCompleted: "notifications.scanCompleted", criticalFinding: "notifications.criticalFinding", validationDone: "notifications.validationDone" };

/** Flat settings saved before the registry → registry keys. Keys already in registry form pass through. */
export function migrateFlat(saved: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(saved)) {
    if (k === "notify" && v && typeof v === "object") {
      for (const [n, b] of Object.entries(v as Record<string, unknown>)) if (NOTIFY_KEYS[n]) out[NOTIFY_KEYS[n]] = b;
    } else out[RENAMED[k] ?? k] = v;
  }
  return out;
}

/** Equal to the registry's default (lists that are sets compare without order). */
export function isDefault(def: SettingDef, value: unknown): boolean {
  if (def.type === "enumList" && Array.isArray(value)) return JSON.stringify([...value].sort()) === JSON.stringify([...def.default].sort());
  return JSON.stringify(value) === JSON.stringify(def.default);
}

/** Why `value` isn't valid for `def`, or null. The same rules as the API's (backend/app/settings_registry.py). */
export function invalidReason(def: SettingDef, value: unknown): string | null {
  const isString = (x: unknown): x is string => typeof x === "string";
  switch (def.type) {
    case "boolean":
      return typeof value === "boolean" ? null : "must be true or false";
    case "enum":
      return isString(value) && def.values.includes(value) ? null : `must be one of ${def.values.map((v) => `"${v}"`).join(", ")}`;
    case "integer":
      if (def.oneOf) return def.oneOf.includes(value as number) ? null : `must be one of ${def.oneOf.join(", ")}`;
      return Number.isInteger(value) && (value as number) >= def.min && (value as number) <= def.max ? null : `must be a whole number from ${def.min} to ${def.max}`;
    case "string":
      if (!isString(value) || !value.trim()) return "must be a non-empty string";
      if (value.length > def.maxLength) return `must be at most ${def.maxLength} characters`;
      return def.pattern && !new RegExp(def.pattern).test(value) ? "contains characters that aren't allowed" : null;
    case "enumList":
      if (!Array.isArray(value) || value.length < def.minItems) return `must be a list of at least ${def.minItems} of ${def.values.map((v) => `"${v}"`).join(", ")}`;
      if (!value.every((x) => isString(x) && def.values.includes(x))) return `may only contain ${def.values.map((v) => `"${v}"`).join(", ")}`;
      return new Set(value).size === value.length ? null : "must not repeat a value";
    case "stringList":
      if (!Array.isArray(value) || value.length > def.maxItems) return `must be a list of at most ${def.maxItems} strings`;
      return value.every((x) => isString(x) && x.length <= def.maxLength) ? null : `may only contain strings of at most ${def.maxLength} characters`;
    case "pathMap": {
      if (!value || typeof value !== "object" || Array.isArray(value)) return `must be an object mapping "owner/name" to a folder path`;
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length > def.maxItems) return `must have at most ${def.maxItems} repositories`;
      for (const [repo, path] of entries) {
        if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(repo)) return `"${repo}" isn't an "owner/name" repository`;
        const why = localPathProblem(path);
        if (why) return `the path for ${repo} ${why}`;
      }
      return null;
    }
    case "keybindings":
      if (!Array.isArray(value) || value.length > 500) return "must be a list of at most 500 bindings";
      return value.every((b) => b && typeof b === "object" && isString(b.command) && /^[a-z0-9-]{1,60}$/.test(b.command) && isString(b.keys) && b.keys.length <= 60) ? null : 'every binding must be { "command": "...", "keys": "..." }';
  }
}

/** A local clone path is an absolute folder path: Windows (C:\code\repo) or POSIX (/home/me/repo); no control characters. */
export function localPathProblem(path: unknown): string | null {
  if (typeof path !== "string" || !path.trim()) return "must be a folder path";
  if (path.length > 500) return "must be at most 500 characters";
  if (/[\u0000-\u001f]/.test(path)) return "contains control characters";
  if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(path)) return "must be absolute (like C:\\code\\repo or /home/you/repo)";
  return null;
}

/** The settings JSON schema (draft-07) the JSON editor validates against. Internal settings aren't in it. */
export function jsonSchema(): Record<string, unknown> {
  const prop = (d: SettingDef): Record<string, unknown> => {
    const base = { description: `${d.title}. ${d.description}`, default: d.default };
    switch (d.type) {
      case "boolean":
        return { ...base, type: "boolean" };
      case "enum":
        return { ...base, type: "string", enum: d.values, ...(d.labels && { enumDescriptions: d.values.map((v) => d.labels![v] ?? v) }) };
      case "integer":
        return { ...base, type: "integer", minimum: d.min, maximum: d.max, ...(d.oneOf && { enum: d.oneOf }) };
      case "string":
        return { ...base, type: "string", minLength: 1, maxLength: d.maxLength, ...(d.pattern && { pattern: d.pattern }) };
      case "enumList":
        return { ...base, type: "array", items: { type: "string", enum: d.values }, minItems: d.minItems, uniqueItems: true };
      case "stringList":
        return { ...base, type: "array", items: { type: "string", maxLength: d.maxLength }, maxItems: d.maxItems };
      case "pathMap":
        return { ...base, type: "object", additionalProperties: { type: "string", maxLength: d.maxLength }, maxProperties: d.maxItems };
      case "keybindings":
        return { ...base, type: "array" };
    }
  };
  return {
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    additionalProperties: false,
    properties: Object.fromEntries(EDITABLE.map((d) => [d.key, prop(d)])),
  };
}
