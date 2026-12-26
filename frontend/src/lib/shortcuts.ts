// The one list of keyboard shortcuts: the global handler, the editor, the command palette and menus, the Keyboard
// shortcuts modal and the shortcuts editor (Settings → Keyboard shortcuts) all read it (docs/02-DESIGN.md mirrors it).
// The user's rebindings (the `keyboard.bindings` setting) replace a command's defaults; everything here resolves them.
//
// Keys are tokens: "Mod" is Ctrl on Windows/Linux and ⌘ on macOS; "Alt" is ⌥ on macOS; "Ctrl" is the Control key on
// macOS. A binding is written "Mod+Shift+F" (pressed together); "G S" is a sequence (pressed one after the other).

import type { KeyBinding } from "./settings/registry";

export type ShortcutGroup = "Panels" | "General" | "Review" | "Navigation" | "Assistant";
export type Platform = "win" | "mac";
/** Where a shortcut works. */
export type When = "anywhere" | "notTyping" | "workspace" | "editor";

export const WHEN_LABEL: Record<When, string> = {
  anywhere: "Anywhere, even while typing",
  notTyping: "Anywhere except while typing in a field",
  workspace: "In the workspace",
  editor: "In the workspace, outside text fields",
};

export interface Shortcut {
  id: string;
  label: string;
  group: ShortcutGroup;
  /** The default keys ([] = no default shortcut). */
  keys: string[];
  sequence?: boolean;
  /** A second default ("Mod+Alt+B" for the AI panel). Rebinding the command replaces both. */
  also?: string;
  when: When;
  /** Why this differs from the desktop-IDE habit (browser-reserved keys). */
  note?: string;
}

export const SHORTCUTS: Shortcut[] = [
  // Panels
  { id: "toggle-sidebar", label: "Toggle sidebar", group: "Panels", keys: ["Mod", "B"], when: "anywhere" },
  { id: "toggle-bottom", label: "Toggle bottom panel", group: "Panels", keys: ["Mod", "J"], when: "anywhere" },
  { id: "toggle-ai", label: "Toggle AI panel", group: "Panels", keys: ["Alt", "B"], also: "Mod+Alt+B", when: "notTyping" },
  { id: "customize-layout", label: "Customize layout", group: "Panels", keys: ["Mod", "Alt", "L"], when: "anywhere" },
  { id: "assistant-focus", label: "Focus the assistant's input", group: "Assistant", keys: ["Mod", "Alt", "A"], when: "anywhere", note: "Ctrl+L is reserved by the browser (it selects the address bar)." },
  { id: "assistant-new", label: "New assistant conversation", group: "Assistant", keys: ["Mod", "Alt", "N"], when: "anywhere", note: "Ctrl+N is reserved by the browser (it opens a new window)." },
  { id: "assistant-history", label: "Assistant history", group: "Assistant", keys: ["Mod", "Alt", "Y"], when: "anywhere", note: "Ctrl+H is reserved by the browser (it opens the browser's history)." },
  { id: "focus-terminal", label: "Focus terminal", group: "Panels", keys: ["Mod", "`"], when: "anywhere" },
  { id: "source-control", label: "Source control", group: "Panels", keys: ["Mod", "Shift", "G"], when: "anywhere" },
  { id: "pull-requests", label: "Pull requests", group: "Panels", keys: [], when: "anywhere" },
  // General
  { id: "palette", label: "Command palette", group: "General", keys: ["Mod", "K"], when: "anywhere" },
  { id: "save", label: "Save", group: "General", keys: ["Mod", "S"], when: "workspace" },
  { id: "close-tab", label: "Close tab", group: "General", keys: ["Alt", "W"], when: "workspace", note: "Ctrl+W is reserved by the browser (it closes the browser tab)." },
  { id: "shortcuts", label: "Show shortcuts", group: "General", keys: ["Mod", "/"], when: "anywhere" },
  { id: "export-pdf", label: "Export report as PDF", group: "General", keys: [], when: "anywhere" },
  // Review
  { id: "next-finding", label: "Next finding", group: "Review", keys: ["F8"], when: "editor" },
  { id: "prev-finding", label: "Previous finding", group: "Review", keys: ["Shift", "F8"], when: "editor" },
  { id: "approve-fix", label: "Approve fix", group: "Review", keys: ["Mod", "Enter"], when: "anywhere" },
  { id: "quick-fix", label: "Finding actions (lightbulb)", group: "Review", keys: ["Mod", "."], when: "editor" },
  { id: "ask-ai", label: "Ask AI about selection", group: "Review", keys: ["Mod", "I"], when: "anywhere" },
  { id: "run-scan", label: "Run full scan", group: "Review", keys: ["Mod", "Shift", "R"], when: "anywhere" },
  // Navigation
  { id: "go-file", label: "Go to file", group: "Navigation", keys: ["Mod", "P"], when: "anywhere" },
  { id: "search-files", label: "Search in files", group: "Navigation", keys: ["Mod", "Shift", "F"], when: "anywhere" },
  { id: "next-tab", label: "Next tab", group: "Navigation", keys: ["Alt", "]"], when: "notTyping", note: "Ctrl+Tab is reserved by the browser (it switches browser tabs)." },
  { id: "prev-tab", label: "Previous tab", group: "Navigation", keys: ["Alt", "["], when: "notTyping", note: "Ctrl+Shift+Tab is reserved by the browser." },
  { id: "go-back", label: "Go Back", group: "Navigation", keys: ["Alt", "←"], when: "notTyping", note: "Also the browser's Back: in the workspace CodeVision takes it for the places you have been; anywhere else it is the page before." },
  { id: "go-forward", label: "Go Forward", group: "Navigation", keys: ["Alt", "→"], when: "notTyping", note: "Also the browser's Forward: in the workspace CodeVision takes it for the places you have been; anywhere else it is the next page." },
  { id: "split-editor", label: "Split editor", group: "Panels", keys: ["Mod", "\\"], when: "anywhere" },
  { id: "focus-group-1", label: "Focus editor group 1", group: "Panels", keys: ["Alt", "1"], when: "anywhere", note: "Ctrl+1 to Ctrl+9 are reserved by the browser (they switch browser tabs)." },
  { id: "focus-group-2", label: "Focus editor group 2", group: "Panels", keys: ["Alt", "2"], when: "anywhere", note: "Ctrl+1 to Ctrl+9 are reserved by the browser (they switch browser tabs)." },
  { id: "focus-group-3", label: "Focus editor group 3", group: "Panels", keys: ["Alt", "3"], when: "anywhere", note: "Ctrl+1 to Ctrl+9 are reserved by the browser (they switch browser tabs)." },
  { id: "move-to-next-group", label: "Move editor to the next group", group: "Panels", keys: ["Alt", "Shift", "]"], when: "notTyping" },
  { id: "show-opened", label: "Show Opened Editors", group: "Navigation", keys: ["Mod", "Alt", "E"], when: "workspace" },
  { id: "close-all", label: "Close All", group: "General", keys: ["Mod", "Alt", "W"], when: "workspace", note: "Ctrl+Shift+W is reserved by the browser (it closes the browser window)." },
  { id: "close-saved", label: "Close Saved", group: "General", keys: ["Mod", "Alt", "U"], when: "workspace" },
  { id: "toggle-preview", label: "Enable Preview Editors", group: "General", keys: [], when: "workspace" },
  { id: "lock-group", label: "Lock Group", group: "Panels", keys: ["Mod", "Alt", "K"], when: "workspace" },
  { id: "configure-editors", label: "Configure Editors", group: "General", keys: [], when: "workspace" },
  { id: "reopen-closed", label: "Reopen Closed Editor", group: "General", keys: ["Mod", "Alt", "R"], when: "workspace", note: "Ctrl+Shift+T is reserved by the browser (it reopens the last closed browser tab)." },
  { id: "compare-with", label: "Compare with…", group: "Review", keys: [], when: "anywhere" },
  { id: "go-finding", label: "Go to finding", group: "Navigation", keys: ["Mod", "Shift", "K"], when: "anywhere" },
  { id: "go-symbol", label: "Go to symbol in file", group: "Navigation", keys: ["Mod", "Shift", "O"], when: "anywhere" },
  { id: "go-repo-symbol", label: "Go to symbol in repository", group: "Navigation", keys: ["Mod", "Alt", "T"], when: "anywhere", note: "Ctrl+T is reserved by the browser (it opens a new tab)." },
  { id: "go-security", label: "Open Security Center", group: "Navigation", keys: ["G", "S"], sequence: true, when: "notTyping" },
  { id: "go-history", label: "Open History", group: "Navigation", keys: ["G", "H"], sequence: true, when: "notTyping" },
];

/** Shortcuts listed in the modal, in the design's order. */
export const MODAL_GROUPS: { group: ShortcutGroup; ids: string[] }[] = [
  { group: "Panels", ids: ["toggle-sidebar", "source-control", "toggle-bottom", "toggle-ai", "focus-terminal"] },
  { group: "General", ids: ["palette", "save", "close-tab", "shortcuts"] },
  { group: "Review", ids: ["next-finding", "prev-finding", "approve-fix", "ask-ai"] },
  { group: "Navigation", ids: ["go-file", "search-files", "next-tab", "go-back"] },
  { group: "Assistant", ids: ["assistant-focus", "assistant-new", "assistant-history"] },
];

/** The shortcuts page's sections (Settings → Keyboard shortcuts), each command in exactly one, in the order shown. Recommended
 * holds the few worth learning first; a command added to SHORTCUTS and not listed here shows under "Other". */
export const SHORTCUT_SECTIONS: { id: string; label: string; ids: string[] }[] = [
  { id: "recommended", label: "Recommended", ids: ["palette", "go-file", "search-files", "save", "shortcuts", "assistant-focus"] },
  { id: "navigation", label: "Navigation", ids: ["go-finding", "go-symbol", "go-repo-symbol", "go-security", "go-history", "next-tab", "prev-tab"] },
  { id: "editor", label: "Editor", ids: ["go-back", "go-forward", "show-opened", "close-tab", "close-all", "close-saved", "reopen-closed", "toggle-preview", "lock-group", "configure-editors", "split-editor", "focus-group-1", "focus-group-2", "focus-group-3", "move-to-next-group", "compare-with", "quick-fix"] },
  { id: "assistant", label: "Assistant", ids: ["assistant-new", "assistant-history", "ask-ai"] },
  { id: "panels", label: "Panels", ids: ["toggle-sidebar", "toggle-bottom", "toggle-ai", "customize-layout", "focus-terminal", "source-control", "pull-requests"] },
  { id: "review", label: "Review", ids: ["next-finding", "prev-finding", "approve-fix", "run-scan", "export-pdf"] },
];
export const shortcut = (id: string) => SHORTCUTS.find((s) => s.id === id);

/** Display label for one key token on a platform. */
export function keyLabel(token: string, platform: Platform) {
  if (token === "Mod") return platform === "mac" ? "⌘" : "Ctrl";
  if (token === "Alt") return platform === "mac" ? "⌥" : "Alt";
  if (token === "Ctrl") return platform === "mac" ? "⌃" : "Ctrl";
  return token;
}

export const isMacPlatform = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

// ── Bindings ─────────────────────────────────────────────────────────────────

/** "Mod+Shift+F", or "G S" for a sequence. */
export const defaultBinding = (s: Shortcut) => (s.keys.length ? s.keys.join(s.sequence ? " " : "+") : "");

/** The parts of a binding: one chord, or the chords of a sequence, each a list of tokens. */
export const chords = (binding: string) => (binding ? binding.split(" ").map((c) => c.split("+")) : []);

/** "Ctrl + Shift + F", "G then S" (for labels and screen readers). */
export const bindingLabel = (binding: string, platform: Platform) =>
  chords(binding)
    .map((c) => c.map((k) => keyLabel(k, platform)).join(" + "))
    .join(" then ");

/** A command's bindings: the user's ("" = removed) instead of the defaults. */
export function bindingsOf(id: string, user: readonly KeyBinding[]): string[] {
  const mine = user.find((b) => b.command === id);
  if (mine) return mine.keys ? [mine.keys] : [];
  const s = shortcut(id);
  if (!s) return [];
  return [defaultBinding(s), s.also ?? ""].filter(Boolean);
}

export const isUserBound = (id: string, user: readonly KeyBinding[]) => user.some((b) => b.command === id);

/** The other commands that use `binding`. */
export const clashes = (id: string, binding: string, user: readonly KeyBinding[]) =>
  binding ? SHORTCUTS.filter((s) => s.id !== id && bindingsOf(s.id, user).includes(binding)) : [];

/** The command a binding runs, if any (the user's bindings first, then the defaults, in list order). */
export function commandFor(binding: string, user: readonly KeyBinding[]): Shortcut | undefined {
  return SHORTCUTS.find((s) => isUserBound(s.id, user) && bindingsOf(s.id, user).includes(binding)) ?? SHORTCUTS.find((s) => bindingsOf(s.id, user).includes(binding));
}

/** First chords that start a sequence ("G" for "G S"). */
export const sequenceStarts = (user: readonly KeyBinding[]) =>
  new Set(SHORTCUTS.flatMap((s) => bindingsOf(s.id, user)).filter((b) => b.includes(" ")).map((b) => b.split(" ")[0]));

// Physical keys (KeyboardEvent.code) ↔ tokens; Monaco's KeyCode names where they differ from the DOM's.
const CODE_TOKEN: Record<string, string> = {
  Backquote: "`", Slash: "/", Backslash: "\\", BracketLeft: "[", BracketRight: "]", Period: ".", Comma: ",", Minus: "-", Equal: "=",
  Semicolon: ";", Quote: "'", Enter: "Enter", Escape: "Escape", Space: "Space", Tab: "Tab", Backspace: "Backspace", Delete: "Delete",
  Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown", Insert: "Insert", ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓",
};
const TOKEN_CODE = Object.fromEntries(Object.entries(CODE_TOKEN).map(([c, t]) => [t, c]));
const MONACO_NAME: Record<string, string> = { ArrowLeft: "LeftArrow", ArrowRight: "RightArrow", ArrowUp: "UpArrow", ArrowDown: "DownArrow" };

function keyToken(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  return CODE_TOKEN[code] ?? null;
}

/** The chord a key press is ("Mod+Shift+F"), or null for a lone modifier or a key with no token. */
export function chordOf(e: Pick<KeyboardEvent, "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">, mac = isMacPlatform()): string | null {
  const key = keyToken(e.code);
  if (!key) return null;
  const tokens = [(mac ? e.metaKey : e.ctrlKey) && "Mod", mac && e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", key].filter(Boolean);
  return tokens.join("+");
}

/** A press that types a character rather than asking for a shortcut: AltGr, which is Ctrl+Alt to a page on Windows (Ctrl+Alt+E is € on
 * many layouts). Layouts differ, so it goes by what the key produced: a symbol or an accented letter, not the key's plain letter or digit. */
export const typesText = (e: Pick<KeyboardEvent, "code" | "key" | "ctrlKey" | "altKey" | "getModifierState">) =>
  (e.getModifierState("AltGraph") || (e.ctrlKey && e.altKey)) && /^(Key|Digit)/.test(e.code) && e.key.length === 1 && !/^[a-z0-9]$/i.test(e.key);

/** A chord as a Monaco keybinding number (KeyMod | KeyCode), or null when Monaco has no such key. */
export function monacoKeybinding(chord: string, monaco: { KeyMod: Record<string, number>; KeyCode: Record<string, number> }): number | null {
  const tokens = chord.split("+");
  const key = tokens[tokens.length - 1];
  const dom = /^[A-Z]$/.test(key) ? `Key${key}` : /^\d$/.test(key) ? `Digit${key}` : /^F\d+$/.test(key) ? key : TOKEN_CODE[key];
  const code = dom ? monaco.KeyCode[MONACO_NAME[dom] ?? dom] : undefined;
  if (code === undefined) return null;
  const mods = { Mod: monaco.KeyMod.CtrlCmd, Ctrl: monaco.KeyMod.WinCtrl, Alt: monaco.KeyMod.Alt, Shift: monaco.KeyMod.Shift };
  return tokens.slice(0, -1).reduce((n, t) => n | (mods[t as keyof typeof mods] ?? 0), code);
}

/** Keys the browser keeps for itself (a page never receives them), with what they do there. */
export function reservedReason(binding: string): string | null {
  const c = binding.split(" ")[0];
  const r: Record<string, string> = {
    "Mod+T": "opens a new browser tab",
    "Mod+N": "opens a new browser window",
    "Mod+W": "closes the browser tab",
    "Mod+Shift+T": "reopens the last closed browser tab",
    "Mod+Shift+N": "opens a private window",
    "Mod+Shift+W": "closes the browser window",
    "Mod+Tab": "switches browser tabs",
    "Mod+Shift+Tab": "switches browser tabs",
    "Mod+Q": "quits the browser on macOS",
    "Alt+F4": "closes the window",
  };
  if (r[c]) return `The browser keeps ${c} (it ${r[c]}), so a web page never receives it.`;
  if (/^Mod\+[1-9]$/.test(c)) return `The browser keeps ${c} (it switches to browser tab ${c.slice(-1)}), so a web page never receives it.`;
  if (c === "Escape" || c === "Enter" || c === "Tab" || c === "Shift+Tab") return `${c} on its own is needed to use dialogs, fields and focus, so it can't be a shortcut.`;
  return null;
}

/** Browser-reserved keys explained in the shortcuts editor (with the shortcut CodeVision uses instead). */
export const RESERVED_NOTES = [
  "Ctrl+T, Ctrl+N and Ctrl+W (⌘ on macOS) open and close browser tabs and windows: use Ctrl+Alt+T for symbols in the repository.",
  "Ctrl+1 to Ctrl+9 switch browser tabs: use Alt+1 to Alt+3 for editor groups.",
  "Ctrl+Tab and Ctrl+Shift+Tab switch browser tabs: use Alt+] and Alt+[ for editor tabs.",
  "Alt+Left and Alt+Right are the browser's Back and Forward too: in the workspace CodeVision takes them, and while you type in a field they do nothing.",
];
