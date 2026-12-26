"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Editor, { type Monaco, type OnMount } from "@monaco-editor/react";
import { EditorSkeleton } from "@/components/states";
import { ArrowRight, Lightbulb } from "lucide-react";
import { EngineBadge, EvidenceTierButton, Kbd, SeverityBadge, toast } from "@/components/ui";
import { locateAnchor } from "@/lib/anchor";
import { cn } from "@/lib/cn";
import type { ChangeSetHunk, Finding } from "@/lib/types";
import { useRouter } from "next/navigation";
import { runCommand, type CommandId } from "@/components/shell/commands";
import { githubDevLink, githubPermalink, vscodeLink } from "@/lib/links";
import { bindingsOf, isMacPlatform, monacoKeybinding, SHORTCUTS } from "@/lib/shortcuts";
import { useApp } from "@/store/app";
import { useEditorGroups } from "@/store/editorGroups";
import { noteCursor } from "@/store/navigation";
import { useSettings } from "@/store/settings";
import { useAssistant } from "@/store/assistant";
import { useWorkspace, type Buffer, type FileKey } from "@/store/workspace";
import { blameKey, useBlame } from "@/store/blame";
import type { BlameCommit, BlameResult } from "@/lib/types";
import { CommitSummary, blameAt, gutterLabel } from "./Blame";
import { FindingActions } from "./FindingActions";
import { EDITOR_THEME, applyIndentation, baseEditorOptions, defineCodeVisionTheme, editorOptionsFrom, useEditorSettings } from "./monacoTheme";
import "@/lib/monacoLoader";

type IEditor = Parameters<OnMount>[0];

/** Where a hunk's old lines (context and removed) sit in the open file, by content: the 1-based first line, or null. */
function placeHunk(content: string, hunk: ChangeSetHunk): number | null {
  const lines = content.split("\n");
  const old = hunk.lines.filter(([op]) => op !== "+").map(([, t]) => t);
  if (!old.length) return null;
  const hint = Math.max(0, hunk.start - 1);
  const at = (i: number) => old.every((t, k) => lines[i + k] === t);
  if (at(hint)) return hint + 1;
  for (let i = 0; i + old.length <= lines.length; i++) if (at(i)) return i + 1;
  return null;
}
type Range = { startLine: number; startCol: number; endLine: number; endCol: number };

/** Finding range in the buffer, skipping the anchor's leading indentation. */
function rangeOf(content: string, f: Finding): Range | null {
  const r = locateAnchor(content, f.anchor);
  if (!r) return null;
  const indent = f.anchor.length - f.anchor.trimStart().length;
  const firstLine = f.anchor.split("\n")[0];
  return { ...r, startCol: r.startCol + Math.min(indent, firstLine.length) };
}

/** How long the pointer may be off both the finding and its card before the card closes (enough to cross to it). */
const HIDE_DELAY = 300;

interface Hover {
  finding: Finding;
  top: number;
  left: number;
  /** Opened from the keyboard (F8): stays until Esc, a click elsewhere or focus leaving it; not tied to the pointer. */
  pinned?: boolean;
}

export function CodeEditor({ fileKey, buffer, group = 0 }: { fileKey: FileKey; buffer: Buffer; group?: number }) {
  const theme = useApp((s) => s.theme);
  const setPanel = useApp((s) => s.setPanel);
  const findings = useWorkspace((s) => s.findings);
  const selectedFindingId = useWorkspace((s) => s.selectedFindingId);
  const revealNonce = useWorkspace((s) => s.revealNonce);
  const flash = useWorkspace((s) => s.flash);
  const editBuffer = useWorkspace((s) => s.editBuffer);
  // Blame in the gutter (the bar above the editor turns it on): the commit and author on the first line of each range, and
  // a card with who, when, the message and a link when the pointer is on a line number.
  const blameOn = useBlame((s) => s.on);
  const blameEntry = useBlame((s) => s.byFile[blameKey(buffer.repoId, buffer.path)]);
  const blame = blameOn && blameEntry && "blame" in blameEntry && blameEntry.blame.available ? blameEntry.blame : undefined;
  const blameRef = useRef<BlameResult | undefined>(undefined);
  useEffect(() => {
    blameRef.current = blame;
  });
  const [blameCard, setBlameCard] = useState<{ commit: BlameCommit; top: number } | null>(null);
  const blameTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // Monaco draws its context menu in a shadow root inside the editor, so react-resizable-panels sees a press on a menu item
  // as a press on the editor, and when the item lies within a resize handle's hit margin it takes the press for a resize:
  // the menu closed and the command never ran. Presses on the menu never reach the panels' pointerdown listener. (Monaco's
  // menu acts on mouse and click events, which still fire; only pointerdown's propagation stops.)
  useEffect(() => {
    const keep = (e: PointerEvent) => {
      if (e.composedPath().some((n) => n instanceof Element && n.classList.contains("monaco-menu-container"))) e.stopPropagation();
    };
    window.addEventListener("pointerdown", keep, true);
    return () => window.removeEventListener("pointerdown", keep, true);
  }, []);

  const router = useRouter();
  const routerRef = useRef(router);
  useEffect(() => {
    routerRef.current = router;
  });
  const editorRef = useRef<IEditor | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const decorations = useRef<ReturnType<IEditor["createDecorationsCollection"]> | null>(null);
  const flashDecorations = useRef<ReturnType<IEditor["createDecorationsCollection"]> | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [hover, setHover] = useState<Hover | null>(null);
  // The lightbulb: shown on the cursor's line when a finding is there; Ctrl+. or a click opens its actions.
  const [bulbLine, setBulbLine] = useState<{ finding: Finding; top: number; left: number } | null>(null);
  const [bulb, setBulb] = useState<{ finding: Finding; top: number; left: number } | null>(null);
  const openBulb = useRef<() => void>(() => {});
  const hoverRef = useRef<Hover | null>(null);
  useEffect(() => {
    hoverRef.current = hover;
  });
  // The pointer is on the card. Checked when a hide timer fires, so a late "left the editor" from Monaco (it can arrive
  // after the card's own pointerenter) never closes the card under the pointer.
  const overCard = useRef(false);
  const explainerOpen = useRef(false); // the evidence-tier explainer inside the card is open
  const cardRef = useRef<HTMLDivElement>(null);
  /** The card must stay: its tier explainer is open, or the card (or anything in it) has the pointer or the focus. */
  const keepCard = () => explainerOpen.current || overCard.current || !!cardRef.current?.contains(document.activeElement);
  const detailsRef = useRef<HTMLButtonElement>(null);
  const cardFor = useWorkspace((s) => s.cardFor);
  /** Close a pointer-opened card soon, unless the pointer is on it by then. A keyboard-opened card ignores the pointer. */
  const hideSoon = (ms: number) => {
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      if (!keepCard() && !hoverRef.current?.pinned) setHover(null);
    }, ms);
  };
  /** Where the card sits for a finding: just under its last line, at its first column. */
  const placeFor = (f: Finding): Pick<Hover, "top" | "left"> | null => {
    const editor = editorRef.current;
    const r = editor && rangeOf(live.current.content, f);
    const at = r && editor.getScrolledVisiblePosition({ lineNumber: r.endLine, column: r.startCol });
    return at ? { top: at.top + at.height + 4, left: Math.max(8, at.left - 8) } : null;
  };
  const closeCard = (refocus: boolean) => {
    clearTimeout(hideTimer.current);
    overCard.current = false;
    explainerOpen.current = false;
    setHover(null);
    if (refocus) editorRef.current?.focus();
  };
  const [ready, setReady] = useState(false);

  const fileFindings = useMemo(
    () => findings.filter((f) => f.status === "open" && f.repoId === buffer.repoId && f.filePath === buffer.path),
    [findings, buffer.repoId, buffer.path],
  );
  // Latest values for Monaco callbacks registered once at mount.
  const live = useRef({ fileFindings, content: buffer.content });
  const groupRef = useRef(group);
  useEffect(() => {
    live.current = { fileFindings, content: buffer.content };
    groupRef.current = group;
  });

  // A change that did not come from typing (a new commit, Reload): only the part of the text that differs is replaced, so the cursor, the
  // scroll position and the undo history stay where they were. (The editor component would replace everything and put the cursor at the
  // end.) It runs before that component's own update, which then finds the text already equal and does nothing.
  useLayoutEffect(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model || model.getValue() === buffer.content) return;
    const old = model.getValue();
    const next = buffer.content;
    let head = 0;
    const most = Math.min(old.length, next.length);
    while (head < most && old.charCodeAt(head) === next.charCodeAt(head)) head++;
    let tail = 0;
    while (tail < most - head && old.charCodeAt(old.length - 1 - tail) === next.charCodeAt(next.length - 1 - tail)) tail++;
    const from = model.getPositionAt(head);
    const to = model.getPositionAt(old.length - tail);
    editor.pushUndoStop();
    editor.executeEdits("github", [{ range: { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column }, text: next.slice(head, next.length - tail) }]);
    editor.pushUndoStop();
  }, [buffer.content]);

  // App shortcuts, with the user's rebindings, that Monaco would otherwise claim (Ctrl+K chord, Ctrl+I suggest,
  // Ctrl+Shift+O symbols, Ctrl+Shift+K delete line, Ctrl+/ comment, F8): every Ctrl/⌘ or function-key binding runs the app's command here.
  // Ctrl+Enter stays Monaco's (insert a line) unless a fix is open, as the global handler does.
  const userBindings = useSettings((s) => s["keyboard.bindings"]);
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;
    const ws = useWorkspace.getState;
    const own: Record<string, () => void> = {
      save: async () => {
        if (await ws().saveBuffer(fileKey)) toast(`Saved ${fileKey.slice(fileKey.lastIndexOf("/") + 1)}`, { tone: "success" });
      },
      "next-finding": () => void ws().stepFinding(1, true),
      "quick-fix": () => openBulb.current(),
      "prev-finding": () => void ws().stepFinding(-1, true),
    };
    const actions = SHORTCUTS.filter((sc) => sc.id !== "approve-fix").flatMap((sc) =>
      bindingsOf(sc.id, userBindings)
        // (Go Back and Go Forward too, but on macOS Alt+Left and Alt+Right stay the editor's own word moves)
        .filter((b) => !b.includes(" ") && (b.startsWith("Mod+") || /(^|\+)F\d+$/.test(b) || (/^go-(back|forward)$/.test(sc.id) && !isMacPlatform())))
        .flatMap((b, i) => {
          const keybinding = monacoKeybinding(b, monaco as unknown as Parameters<typeof monacoKeybinding>[1]);
          if (keybinding === null) return [];
          const run = own[sc.id] ?? (() => runCommand(sc.id as CommandId, routerRef.current));
          return [editor.addAction({ id: `codevision.${sc.id}.${i}`, label: `CodeVision: ${sc.label}`, keybindings: [keybinding], run })];
        }),
    );
    return () => actions.forEach((a) => a.dispose());
  }, [userBindings, fileKey, ready]);

  // The editor's context menu (right-click, Shift+F10): ask, explain or fix the selection, and links to the same lines.
  const repoRef = useRef(useApp.getState().repos.find((r) => r.id === buffer.repoId));
  const repo = useApp((s) => s.repos.find((r) => r.id === buffer.repoId));
  const clonePaths = useSettings((s) => s["git.localClonePaths"]);
  const clonePathRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    repoRef.current = repo;
    clonePathRef.current = repo ? clonePaths[repo.fullName] : undefined;
  });
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const lines = () => {
      const sel = editor.getSelection();
      const pos = editor.getPosition();
      return sel && !sel.isEmpty()
        ? { start: sel.startLineNumber, end: sel.endLineNumber - (sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? 1 : 0), column: sel.startColumn }
        : { start: pos?.lineNumber ?? 1, end: pos?.lineNumber ?? 1, column: pos?.column ?? 1 };
    };
    const where = (l: { start: number; end: number }) => (l.end > l.start ? `lines ${l.start}–${l.end}` : `line ${l.start}`);
    const place = () => {
      const r = repoRef.current;
      const l = lines();
      return r && r.commit ? { owner: r.owner, name: r.name, commit: r.commit, path: buffer.path, startLine: l.start, endLine: l.end, column: l.column } : null;
    };
    const noCommit = () => toast("This repository hasn't been scanned yet", { tone: "info", description: "Links point at the scanned commit, so they need a scan first." });
    const compose = (target: "chat" | "assistant", text: string) => {
      setPanel("ai", true);
      useWorkspace.setState({ aiTab: "chat", composerPrefill: { target, text, nonce: Date.now() } });
      useAssistant.getState().setView(target);
    };
    const actions: { id: string; label: string; run: () => void }[] = [
      { id: "ask", label: "Ask CodeVision about this", run: () => compose("chat", `About ${where(lines())} of ${buffer.path}: `) },
      { id: "explain", label: "Explain selection", run: () => runCommand("ask-ai", routerRef.current) },
      { id: "fix", label: "Fix selection (approval still required)", run: () => compose("assistant", `Propose a fix for ${where(lines())} of ${buffer.path}.`) },
      {
        id: "permalink",
        label: "Copy permalink",
        run: () => {
          const p = place();
          if (!p) return noCommit();
          void navigator.clipboard.writeText(githubPermalink(p)).then(
            () => toast("Permalink copied", { description: githubPermalink(p) }),
            () => toast("Couldn't copy the permalink", { tone: "error", description: githubPermalink(p) }),
          );
        },
      },
      {
        id: "vscode",
        label: "Open in VS Code",
        run: () => {
          const r = repoRef.current;
          const l = lines();
          const url = vscodeLink(clonePathRef.current, { path: buffer.path, startLine: l.start, column: l.column });
          if (!url)
            return toast("Where is this repository on your computer?", {
              tone: "info",
              description: `Set its folder once in Settings → All settings → Local clone paths (${r?.fullName ?? "this repository"}). It stays in your settings and is never sent to GitHub.`,
            });
          window.location.href = url;
        },
      },
      { id: "githubdev", label: "Open in github.dev", run: () => { const p = place(); return p ? void window.open(githubDevLink(p), "_blank", "noopener,noreferrer") : noCommit(); } },
      { id: "github", label: "Open on GitHub", run: () => { const p = place(); return p ? void window.open(githubPermalink(p), "_blank", "noopener,noreferrer") : noCommit(); } },
    ];
    const added = actions.map((a, i) => editor.addAction({ id: `codevision.context.${a.id}`, label: a.label, contextMenuGroupId: "0_codevision", contextMenuOrder: i + 1, run: a.run }));
    // The menu from the keyboard: Shift+F10 or the Menu key (Monaco's own binding doesn't always reach it in a page).
    const { KeyMod, KeyCode } = monacoRef.current!;
    added.push(editor.addAction({ id: "codevision.context.open", label: "Show the editor's context menu", keybindings: [KeyMod.Shift | KeyCode.F10, KeyCode.ContextMenu], run: (ed) => ed.trigger("keyboard", "editor.action.showContextMenu", {}) }));
    return () => added.forEach((a) => a.dispose());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- registered once per editor; the handlers read refs
  }, [ready]);

  // Settings → Editor (font, wrapping, minimap, cursor, whitespace...) apply at once; indentation per open file.
  const editorSettings = useEditorSettings();
  const editorOptions = useMemo(() => editorOptionsFrom(editorSettings), [editorSettings]);
  useEffect(() => {
    monacoRef.current?.editor.remeasureFonts();
  }, [editorOptions.fontFamily, editorOptions.fontSize, editorOptions.fontLigatures, ready]);
  useEffect(() => {
    applyIndentation(editorRef.current?.getModel(), editorSettings);
  }, [editorSettings, fileKey, ready]);

  // Theme follows the app theme (tokens are re-read after data-theme changes).
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco) return;
    defineCodeVisionTheme(monaco, theme === "dark");
    monaco.editor.setTheme(EDITOR_THEME);
  }, [theme, ready]);

  // The assistant's change set, in place: removed lines tinted where they are, added lines in a zone under them, each hunk with
  // Accept and Reject. A preview only: the file itself is never edited by it (the pull request carries the change).
  const changeSet = useAssistant((s) => {
    const sets = Object.values(s.byRepo[buffer.repoId]?.changeSets ?? {}).filter((c) => c.status === "ready" && c.items.some((i) => i.file === buffer.path));
    return sets.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))[0] ?? null;
  });
  const changeDecorations = useRef<ReturnType<IEditor["createDecorationsCollection"]> | null>(null);
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;
    const zones: string[] = [];
    const widgets: { getId: () => string; getDomNode: () => HTMLElement; getPosition: () => { position: { lineNumber: number; column: number }; preference: number[] } }[] = [];
    const removed: { range: InstanceType<Monaco["Range"]>; options: { isWholeLine: boolean; className: string } }[] = [];
    const add: { after: number; lines: string[]; hunk: ChangeSetHunk; last: boolean }[] = [];
    for (const item of changeSet?.items.filter((i) => i.file === buffer.path) ?? []) {
      for (const hunk of item.hunks) {
        const first = placeHunk(buffer.content, hunk);
        if (first === null) continue;
        let line = first - 1; // the last old line passed
        let run: string[] = [];
        const groups: { after: number; lines: string[] }[] = [];
        for (const [op, text] of hunk.lines) {
          if (op === "+") run.push(text);
          else {
            if (run.length) {
              groups.push({ after: line, lines: run });
              run = [];
            }
            line += 1;
            if (op === "-") removed.push({ range: new monaco.Range(line, 1, line, 1), options: { isWholeLine: true, className: hunk.accepted ? "cv-change-removed" : "cv-change-removed-off" } });
          }
        }
        if (run.length) groups.push({ after: line, lines: run });
        if (!groups.length) groups.push({ after: line, lines: [] });
        groups.forEach((g, k) => add.push({ ...g, hunk, last: k === groups.length - 1 }));
      }
    }
    changeDecorations.current?.clear();
    changeDecorations.current = editor.createDecorationsCollection(removed);
    const lineHeight = editor.getOption(monaco.editor.EditorOption.lineHeight);
    const fontSize = editor.getOption(monaco.editor.EditorOption.fontSize);
    editor.changeViewZones((acc) => {
      for (const z of add) {
        const node = document.createElement("div");
        node.className = cn("cv-change-zone", !z.hunk.accepted && "cv-change-zone-off");
        node.style.fontSize = `${fontSize}px`;
        node.setAttribute("role", "group");
        node.setAttribute("aria-label", `Proposed change: ${z.hunk.added} lines added, ${z.hunk.removed} removed (${z.hunk.accepted ? "accepted" : "rejected"})`);
        for (const text of z.lines) {
          const row = document.createElement("div");
          row.className = "cv-change-added";
          row.style.height = row.style.lineHeight = `${lineHeight}px`;
          row.textContent = `+ ${text}`;
          node.appendChild(row);
        }
        if (z.last && changeSet) {
          const bar = document.createElement("div");
          bar.className = "cv-change-bar";
          bar.style.height = `${Math.round(lineHeight * 1.6)}px`;
          for (const accepted of [true, false]) {
            const b = document.createElement("button");
            b.type = "button";
            b.textContent = accepted ? "Accept" : "Reject";
            b.setAttribute("aria-pressed", String(z.hunk.accepted === accepted));
            b.onclick = () => void useAssistant.getState().decideHunks(buffer.repoId, changeSet.id, { [z.hunk.id]: accepted });
            bar.appendChild(b);
          }
          const note = document.createElement("span");
          note.textContent = z.hunk.accepted ? "Proposed change · accepted" : "Proposed change · rejected";
          bar.appendChild(note);
          // The bar is a content widget (Monaco's interactive layer, above the text), placed at the bottom of the zone: a view
          // zone itself sits under the text layer and never gets the pointer.
          const lineNumber = Math.min(z.after + 1, editor.getModel()?.getLineCount() ?? z.after + 1);
          const above = lineNumber > z.after;
          widgets.push({
            getId: () => `cv-change-bar-${changeSet.id}-${z.hunk.id}`,
            getDomNode: () => bar,
            getPosition: () => ({ position: { lineNumber, column: 1 }, preference: [above ? monaco.editor.ContentWidgetPositionPreference.ABOVE : monaco.editor.ContentWidgetPositionPreference.BELOW] }),
          });
        }
        zones.push(acc.addZone({ afterLineNumber: z.after, heightInLines: z.lines.length + (z.last ? 1.6 : 0), domNode: node }));
      }
    });
    widgets.forEach((w) => editor.addContentWidget(w));
    return () => {
      changeDecorations.current?.clear();
      editor.changeViewZones((acc) => zones.forEach((id) => acc.removeZone(id)));
      widgets.forEach((w) => editor.removeContentWidget(w));
    };
  }, [changeSet, buffer.content, buffer.path, buffer.repoId, ready]);

  // Squiggles, gutter dots and the selected-finding highlight.
  const paint = (pulse: boolean) => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;
    const items = fileFindings.flatMap((f) => {
      const r = rangeOf(buffer.content, f);
      if (!r) return [];
      const selected = f.id === selectedFindingId;
      return [
        {
          range: new monaco.Range(r.startLine, r.startCol, r.endLine, r.endCol),
          options: { inlineClassName: `cv-squiggle-${f.severity}`, stickiness: 1 },
        },
        {
          range: new monaco.Range(r.startLine, 1, r.endLine, 1),
          options: {
            isWholeLine: true,
            className: selected ? (pulse ? "cv-line-selected" : "cv-line-finding") : "cv-line-finding",
            glyphMarginClassName: `cv-glyph cv-glyph-${f.severity}`,
            overviewRuler: { color: getComputedStyle(document.documentElement).getPropertyValue(`--sev-${f.severity}`).trim(), position: 4 },
            minimap: { color: getComputedStyle(document.documentElement).getPropertyValue(`--sev-${f.severity}`).trim(), position: 1 },
          },
        },
      ];
    });
    if (!decorations.current) decorations.current = editor.createDecorationsCollection(items);
    else decorations.current.set(items);
  };

  useEffect(() => {
    paint(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- paint reads the same deps
  }, [fileFindings, buffer.content, selectedFindingId, ready]);

  // Reveal + pulse the selected finding when asked (selection from list, problems, F8…).
  useEffect(() => {
    const editor = editorRef.current;
    const f = fileFindings.find((x) => x.id === selectedFindingId);
    if (!editor || !f) return;
    const r = rangeOf(buffer.content, f);
    if (!r) return;
    editor.revealLinesInCenterIfOutsideViewport(r.startLine, r.endLine);
    editor.setPosition({ lineNumber: r.startLine, column: r.startCol });
    // Re-add the class so the pulse animation restarts.
    paint(false);
    const id = requestAnimationFrame(() => paint(true));
    return () => cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on explicit reveal requests
  }, [revealNonce, ready]);

  // F8 from the keyboard: open the next finding's card, focused, once its file is showing and the line is revealed.
  useEffect(() => {
    if (!ready || !cardFor) return;
    const f = live.current.fileFindings.find((x) => x.id === cardFor);
    if (!f) return;
    // Wait (a few frames at most) for the reveal to put the line on screen, then place the card and clear the request.
    let tries = 0;
    const place = () => {
      const at = placeFor(f);
      if (at || ++tries > 30) {
        useWorkspace.setState({ cardFor: null });
        if (at) setHover({ finding: f, ...at, pinned: true });
      } else id = requestAnimationFrame(place);
    };
    let id = requestAnimationFrame(place);
    return () => cancelAnimationFrame(id);
  }, [cardFor, ready, fileFindings]);
  useEffect(() => {
    if (hover?.pinned) detailsRef.current?.focus();
  }, [hover?.pinned, hover?.finding.id]);

  // Jump to a line (search-in-files results).
  const revealLine = useWorkspace((s) => s.revealLine);
  useEffect(() => {
    const editor = editorRef.current;
    // (the same file can be open in two groups: the focused one's editor goes there)
    if (!editor || !revealLine || revealLine.key !== fileKey || group !== useEditorGroups.getState().focused) return;
    editor.revealLineInCenter(revealLine.line);
    editor.setPosition({ lineNumber: revealLine.line, column: revealLine.col ?? 1 });
    if (revealLine.focus !== false) editor.focus();
  }, [revealLine, fileKey, group, ready]);

  // Flash lines just changed by an approved fix (before → after).
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || !flash || flash.key !== fileKey) return;
    editor.revealLinesInCenterIfOutsideViewport(flash.startLine, flash.endLine);
    const items = [{ range: new monaco.Range(flash.startLine, 1, flash.endLine, 1), options: { isWholeLine: true, className: "cv-line-applied" } }];
    if (!flashDecorations.current) flashDecorations.current = editor.createDecorationsCollection(items);
    else flashDecorations.current.set(items);
    const t = setTimeout(() => flashDecorations.current?.clear(), 1700);
    return () => clearTimeout(t);
  }, [flash, fileKey, ready]);

  const onMount: OnMount = (editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    document.fonts?.ready.then(() => monaco.editor.remeasureFonts());
    const ws = useWorkspace.getState;
    editor.onDidChangeCursorPosition((e) => {
      ws().setCursor(e.position.lineNumber, e.position.column);
      // Replaced text (a new commit, a reload) moves the cursor without going anywhere; a click or an arrow key is the person's own move.
      const { ContentFlush, RecoverFromMarkers, Explicit } = monaco.editor.CursorChangeReason;
      noteCursor(fileKey, groupRef.current, e.position.lineNumber, e.position.column, e.reason === ContentFlush || e.reason === RecoverFromMarkers ? null : e.reason === Explicit ? "user" : "jump");
      const { fileFindings: list, content } = live.current;
      const line = e.position.lineNumber;
      const f = list.find((x) => {
        const r = rangeOf(content, x);
        return r && line >= r.startLine && line <= r.endLine;
      });
      const top = editor.getTopForLineNumber(line) - editor.getScrollTop();
      setBulbLine(f ? { finding: f, top, left: Math.max(0, editor.getLayoutInfo().contentLeft - 18) } : null);
    });
    editor.onDidChangeCursorSelection((e) => {
      const sel = e.selection;
      useWorkspace.setState({
        selection: sel.isEmpty() ? null : { startLine: sel.startLineNumber, endLine: sel.endLineNumber, text: editor.getModel()?.getValueInRange(sel) ?? "" },
      });
    });
    // Custom finding hover card (8b): shows when the pointer is over a finding's lines.
    editor.onMouseMove((e) => {
      const onGutter = e.target.type === monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS;
      const range = onGutter && e.target.position ? blameAt(blameRef.current, e.target.position.lineNumber) : undefined;
      clearTimeout(blameTimer.current);
      if (range) {
        const top = editor.getTopForLineNumber(e.target.position!.lineNumber) - editor.getScrollTop() + editor.getOption(monaco.editor.EditorOption.lineHeight) + 2;
        setBlameCard((c) => (c?.commit.sha === range.commit.sha && Math.abs(c.top - top) < 1 ? c : { commit: range.commit, top }));
        return;
      }
      blameTimer.current = setTimeout(() => setBlameCard(null), HIDE_DELAY);
      const pos = e.target.position;
      const { fileFindings: list, content } = live.current;
      const hit = pos
        ? list.find((f) => {
            const r = rangeOf(content, f);
            return r && pos.lineNumber >= r.startLine && pos.lineNumber <= r.endLine;
          })
        : undefined;
      if (!hit || !pos) {
        hideSoon(HIDE_DELAY);
        return;
      }
      clearTimeout(hideTimer.current);
      if (explainerOpen.current) return; // the explainer is being read: the card doesn't switch under it
      const at = placeFor(hit);
      if (!at) return;
      setHover((h) => (h?.finding.id === hit.id ? h : { finding: hit, ...at }));
    });
    editor.onMouseLeave(() => hideSoon(HIDE_DELAY));
    editor.onMouseDown(() => hoverRef.current?.pinned && closeCard(false));
    // A keyboard-opened card follows its line while the editor scrolls; a pointer-opened one closes.
    editor.onDidScrollChange(() => {
      setBulbLine(null);
      const h = hoverRef.current;
      if (!h) return;
      if (!h.pinned && !keepCard()) return setHover(null);
      const at = placeFor(h.finding);
      if (at) setHover({ ...h, ...at }); // mid-scroll the line may not be on screen yet: keep the card where it was
    });
    setReady(true);
  };

  const openDetails = async (f: Finding) => {
    closeCard(false);
    setPanel("ai", true);
    await useWorkspace.getState().showFindingDetails(f.id);
    // Focus the finding in the panel, so the keyboard carries on from its details.
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-finding="${f.id}"] > button`)?.focus());
  };
  // Ctrl+. (and the lightbulb): the finding on the cursor's line, else an honest note.
  useEffect(() => {
    openBulb.current = () => {
      const editor = editorRef.current;
      const line = editor?.getPosition()?.lineNumber;
      const f = line ? live.current.fileFindings.find((x) => {
        const r = rangeOf(live.current.content, x);
        return r && line >= r.startLine && line <= r.endLine;
      }) : undefined;
      if (!editor || !f) return void toast("No finding on this line", { tone: "info", description: "Move the cursor to a line with a finding, then press Ctrl+." });
      closeCard(false);
      const top = editor.getTopForLineNumber(line!) - editor.getScrollTop() + editor.getOption(monacoRef.current!.editor.EditorOption.lineHeight) + 2;
      setBulb({ finding: f, top, left: Math.max(8, editor.getLayoutInfo().contentLeft - 18) });
    };
  });
  const step = (dir: 1 | -1) => {
    clearTimeout(hideTimer.current);
    void useWorkspace.getState().stepFinding(dir, true);
  };

  return (
    <div className="relative h-full min-h-0" onMouseLeave={() => !hoverRef.current?.pinned && !keepCard() && setHover(null)}>
      {bulbLine && !bulb && (
        <button
          type="button"
          tabIndex={-1}
          aria-label="Show finding actions (Ctrl+.)"
          title="Finding actions (Ctrl+.)"
          onClick={() => openBulb.current()}
          style={{ top: bulbLine.top, left: bulbLine.left }}
          className="absolute z-20 flex size-4.5 items-center justify-center rounded-xs text-warning hover:bg-hover"
        >
          <Lightbulb size={13} aria-hidden />
        </button>
      )}
      {bulb && (
        <FindingActions
          finding={bulb.finding}
          top={bulb.top}
          left={bulb.left}
          onClose={(refocus) => {
            setBulb(null);
            if (refocus) editorRef.current?.focus();
          }}
        />
      )}
      {blameCard && (
        <div
          role="dialog"
          aria-label={`Commit ${blameCard.commit.short}`}
          onPointerEnter={() => clearTimeout(blameTimer.current)}
          onPointerLeave={() => {
            blameTimer.current = setTimeout(() => setBlameCard(null), HIDE_DELAY);
          }}
          style={{ top: blameCard.top, left: 8 }}
          className="glass-popover absolute z-(--z-dropdown) w-[min(380px,calc(100%-16px))] animate-fade rounded-md border border-border px-3 py-2.5"
        >
          <CommitSummary commit={blameCard.commit} />
        </div>
      )}
      <Editor
        // (the same file in another editor group gets its own model; both follow the one buffer)
        path={group ? `${fileKey}#group-${group + 1}` : fileKey}
        value={buffer.content}
        language={buffer.language}
        theme={EDITOR_THEME}
        loading={<EditorSkeleton />}
        beforeMount={(monaco) => {
          defineCodeVisionTheme(monaco, theme === "dark");
          // Only findings mark code. The editor can't resolve a repo's imports/packages, so its own
          // type errors would be noise that looks like findings; syntax errors stay on.
          for (const lang of [monaco.languages.typescript.typescriptDefaults, monaco.languages.typescript.javascriptDefaults]) {
            lang.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
          }
        }}
        onMount={onMount}
        onChange={(v) => editBuffer(fileKey, v ?? "")}
        options={{
          ...baseEditorOptions,
          ...editorOptions,
          ariaLabel: `Editor: ${buffer.path}`,
          // Blame on: the commit and author on the first line of each range, before the line number (a wider gutter).
          ...(blame
            ? { lineNumbers: (n: number) => (gutterLabel(blame, n) ? `${gutterLabel(blame, n)}  ${n}` : String(n)), lineNumbersMinChars: 28 }
            : { lineNumbers: editorOptions.lineNumbers }),
        }}
      />
      {hover && (
        <div
          ref={cardRef}
          role="dialog"
          aria-label={`Finding: ${hover.finding.title}`}
          aria-describedby="cv-card-message"
          onPointerEnter={() => {
            overCard.current = true;
            clearTimeout(hideTimer.current);
          }}
          onPointerLeave={() => {
            overCard.current = false;
            hideSoon(HIDE_DELAY);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              closeCard(true);
            } else if (e.key === "F8") {
              e.preventDefault();
              e.stopPropagation(); // the workspace's own F8 would step a second time
              step(e.shiftKey ? -1 : 1);
            }
          }}
          onBlur={(e) => {
            if (hover.pinned && !cardRef.current?.contains(e.relatedTarget as Node | null)) closeCard(false);
          }}
          style={{ top: hover.top, left: hover.left }}
          className="glass-popover absolute z-(--z-dropdown) flex w-[min(400px,calc(100%-16px))] animate-fade flex-col rounded-md border border-border"
        >
          <div className="flex flex-col gap-2.25 px-3.5 py-3">
            <div className="flex items-center gap-1.5">
              <SeverityBadge severity={hover.finding.severity} />
              <EngineBadge engine={hover.finding.engine} />
              <EvidenceTierButton
                evidence={hover.finding.evidence}
                onOpenChange={(open) => {
                  explainerOpen.current = open;
                  if (open) clearTimeout(hideTimer.current); // a hide that was already on its way is cancelled
                  else if (!keepCard() && !hoverRef.current?.pinned) hideSoon(HIDE_DELAY);
                }}
              />
              {hover.finding.cwe && <span className="ml-auto font-mono text-caption text-dim">{hover.finding.cwe}</span>}
            </div>
            <button
              type="button"
              tabIndex={-1}
              id="cv-card-message"
              onClick={() => openDetails(hover.finding)}
              className="cursor-pointer text-left text-body leading-snug font-medium text-pretty hover:text-link"
            >
              {hover.finding.message}
            </button>
          </div>
          <div className="flex items-center gap-2 border-t border-glass-border px-3.5 py-2.25">
            <button
              ref={detailsRef}
              type="button"
              onClick={() => openDetails(hover.finding)}
              className="flex items-center gap-1.25 rounded-xs text-callout font-medium text-link hover:underline"
            >
              View details
              <ArrowRight size={13} aria-hidden />
            </button>
            <button
              type="button"
              onClick={() => step(1)}
              aria-label="Next finding (F8)"
              className="ml-auto flex items-center gap-1.5 rounded-xs text-caption text-dim hover:text-text"
            >
              <Kbd>F8</Kbd>
              next finding
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
