import type { Monaco } from "@monaco-editor/react";
import { useShallow } from "zustand/react/shallow";
import type { SettingValues } from "@/lib/settings/registry";
import { EDITOR_FONTS, lineHeightFor, useSettings } from "@/store/settings";

// Monaco needs literal colours, so the theme is built at runtime from our CSS
// design tokens — the editor follows dark/light without any hex in code.

/** Convert a computed token (#rgb, #rgba, #rrggbb, #rrggbbaa or rgb(r g b / a)) to Monaco's #rrggbb[aa]. */
export function toHex(value: string, alpha?: number): string {
  const v = value.trim();
  let r = 0,
    g = 0,
    b = 0,
    a = 1;
  if (v.startsWith("#")) {
    // The CSS build may minify rgb(… / a) tokens to 4- or 8-digit hex — keep their alpha.
    const h = v.length <= 5 ? [...v.slice(1)].map((c) => c + c).join("") : v.slice(1);
    [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    if (h.length === 8) a = parseInt(h.slice(6, 8), 16) / 255;
  } else {
    const nums = v.match(/[\d.]+/g)?.map(Number) ?? [];
    [r, g, b] = nums;
    if (nums.length > 3) a = nums[3];
  }
  if (alpha !== undefined) a = alpha;
  const hex = (n: number) => Math.round(n).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}${a < 1 ? hex(a * 255) : ""}`;
}

export const EDITOR_THEME = "codevision";

export function defineCodeVisionTheme(monaco: Monaco, dark: boolean) {
  const css = getComputedStyle(document.documentElement);
  const t = (name: string, alpha?: number) => toHex(css.getPropertyValue(name) || "#000000", alpha);
  const bare = (name: string) => t(name).slice(1, 7);

  monaco.editor.defineTheme(EDITOR_THEME, {
    base: dark ? "vs-dark" : "vs",
    inherit: true,
    rules: [
      { token: "", foreground: bare("--text") },
      { token: "comment", foreground: bare("--syntax-comment"), fontStyle: "italic" },
      { token: "keyword", foreground: bare("--syntax-keyword") },
      { token: "string", foreground: bare("--syntax-number") },
      { token: "number", foreground: bare("--syntax-number") },
      { token: "type", foreground: bare("--syntax-type") },
      { token: "type.identifier", foreground: bare("--syntax-type") },
      { token: "identifier.function", foreground: bare("--syntax-function") },
      { token: "tag", foreground: bare("--syntax-keyword") },
      { token: "attribute.name", foreground: bare("--syntax-function") },
      { token: "delimiter", foreground: bare("--text-muted") },
      { token: "tag.decorator", foreground: bare("--text-muted") },
      { token: "annotation", foreground: bare("--text-muted") },
    ],
    colors: {
      "editor.background": t("--bg"),
      "editor.foreground": t("--text"),
      "editorLineNumber.foreground": t("--text-dim"),
      "editorLineNumber.activeForeground": t("--text"),
      "editor.lineHighlightBackground": t("--line-highlight"),
      "editor.lineHighlightBorder": t("--bg", 0),
      "editor.selectionBackground": t("--accent", 0.28),
      "editor.inactiveSelectionBackground": t("--accent", 0.14),
      "editorCursor.foreground": t("--text"),
      "editorIndentGuide.background1": t("--border"),
      "editorIndentGuide.activeBackground1": t("--border-strong"),
      "editorGutter.background": t("--bg"),
      "editorWidget.background": t("--elevated"),
      "editorWidget.border": t("--border"),
      "editorHoverWidget.background": t("--elevated"),
      "editorHoverWidget.border": t("--border"),
      "minimap.background": t("--bg"),
      "scrollbarSlider.background": t("--border", 0.6),
      "scrollbarSlider.hoverBackground": t("--border-strong", 0.8),
      "editorOverviewRuler.border": t("--bg", 0),
      "diffEditor.insertedTextBackground": t("--success", 0.22),
      "diffEditor.removedTextBackground": t("--error", 0.26),
      "diffEditor.insertedLineBackground": t("--success", 0.09),
      "diffEditor.removedLineBackground": t("--error", 0.09),
      "diffEditorGutter.insertedLineBackground": t("--success", 0.12),
      "diffEditorGutter.removedLineBackground": t("--error", 0.12),
      "diffEditor.diagonalFill": t("--border", 0.5),
      focusBorder: t("--focus", 0),
    },
  });
}

export const baseEditorOptions = {
  fontFamily: "var(--font-jetbrains), ui-monospace, monospace",
  fontSize: 13,
  lineHeight: 21,
  minimap: { enabled: true, renderCharacters: false, scale: 1 },
  folding: true,
  glyphMargin: true,
  lineNumbersMinChars: 3,
  renderLineHighlight: "line" as const,
  scrollBeyondLastLine: false,
  padding: { top: 6 },
  fixedOverflowWidgets: true,
  automaticLayout: true,
};

/** The settings an editor follows (Settings → Editor), picked from the settings store. */
export type EditorSettings = Pick<
  SettingValues,
  | "editor.fontFamily"
  | "editor.fontSize"
  | "editor.fontLigatures"
  | "editor.wordWrap"
  | "editor.minimap.enabled"
  | "editor.lineNumbers"
  | "editor.renderWhitespace"
  | "editor.cursorStyle"
  | "editor.cursorBlinking"
  | "editor.smoothScrolling"
  | "editor.stickyScroll.enabled"
  | "editor.bracketPairColorization.enabled"
  | "editor.tabSize"
  | "editor.insertSpaces"
  | "editor.detectIndentation"
  | "workbench.reduceMotion"
>;
const EDITOR_KEYS = [
  "editor.fontFamily", "editor.fontSize", "editor.fontLigatures", "editor.wordWrap", "editor.minimap.enabled", "editor.lineNumbers",
  "editor.renderWhitespace", "editor.cursorStyle", "editor.cursorBlinking", "editor.smoothScrolling", "editor.stickyScroll.enabled",
  "editor.bracketPairColorization.enabled", "editor.tabSize", "editor.insertSpaces", "editor.detectIndentation", "workbench.reduceMotion",
] as const satisfies readonly (keyof EditorSettings)[];

/** The editor settings, re-rendering only when one of them changes. */
export const useEditorSettings = (): EditorSettings =>
  useSettings(useShallow((s) => Object.fromEntries(EDITOR_KEYS.map((k) => [k, s[k]])) as EditorSettings));

/** Monaco options for the editor settings. Reduce motion (the setting or the OS's) stops blinking and smooth scrolling. */
export function editorOptionsFrom(s: EditorSettings) {
  const still = s["workbench.reduceMotion"] || (typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  return {
    fontFamily: EDITOR_FONTS[s["editor.fontFamily"]].stack(),
    fontSize: s["editor.fontSize"],
    lineHeight: lineHeightFor(s["editor.fontSize"]),
    fontLigatures: s["editor.fontLigatures"],
    wordWrap: s["editor.wordWrap"],
    minimap: { ...baseEditorOptions.minimap, enabled: s["editor.minimap.enabled"] },
    lineNumbers: s["editor.lineNumbers"],
    renderWhitespace: s["editor.renderWhitespace"],
    cursorStyle: s["editor.cursorStyle"],
    cursorBlinking: still ? ("solid" as const) : s["editor.cursorBlinking"],
    smoothScrolling: !still && s["editor.smoothScrolling"],
    stickyScroll: { enabled: s["editor.stickyScroll.enabled"] },
    bracketPairColorization: { enabled: s["editor.bracketPairColorization.enabled"] },
  };
}

type TextModel = { detectIndentation: (insertSpaces: boolean, tabSize: number) => void; updateOptions: (o: { tabSize: number; insertSpaces: boolean }) => void };

/** Tab size and spaces for an open file: its own indentation when "Detect indentation" is on (the settings are the
 * fallback when it can't be told), else the settings. */
export function applyIndentation(model: TextModel | null | undefined, s: EditorSettings) {
  if (!model) return;
  if (s["editor.detectIndentation"]) model.detectIndentation(s["editor.insertSpaces"], s["editor.tabSize"]);
  else model.updateOptions({ tabSize: s["editor.tabSize"], insertSpaces: s["editor.insertSpaces"] });
}
