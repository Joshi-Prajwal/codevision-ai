"use client";

import { useEffect, useState } from "react";
import { loader, type Monaco } from "@monaco-editor/react";
import { Box, Braces, ChevronDown, ChevronRight, Shapes, SquareFunction, Type, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
import { parseSymbols, symbolLanguage, type CodeSymbol, type SymbolKind } from "@/lib/symbols";
import { splitKey, useWorkspace } from "@/store/workspace";
import { useSavedSection } from "@/lib/layout";

// The open file's symbols: Monaco's own language service where it has one (TypeScript and JavaScript), else the
// lightweight parser (Python, Go, Java), on the text as it is in the editor; "No symbols found" otherwise, honestly.

export const KIND_ICON: Record<SymbolKind, LucideIcon> = {
  class: Box, struct: Box, interface: Shapes, enum: Shapes, type: Type, function: SquareFunction, method: SquareFunction, constant: Braces,
};

type TextModel = { uri: { path: string; toString(): string }; getValue(): string; getPositionAt(offset: number): { lineNumber: number }; getLineContent(line: number): string };
type NavItem = { text: string; kind: string; spans: { start: number }[]; childItems?: NavItem[] };
const NAV_KIND: Record<string, SymbolKind> = { class: "class", interface: "interface", enum: "enum", type: "type", function: "function", method: "method", const: "function" };

/** Symbols from Monaco's TypeScript service for a JS/TS model, or null when it has none for this file. */
async function monacoSymbols(path: string, text: string): Promise<CodeSymbol[] | null> {
  const monaco = loader.__getMonacoInstance?.() as Monaco | null;
  if (!monaco || symbolLanguage(path) !== "javascript") return null;
  const models = monaco.editor.getModels() as unknown as TextModel[];
  const model = models.find((m) => m.uri.path.endsWith(`/${path}`) || m.uri.path === path || m.uri.toString().endsWith(path));
  if (!model || model.getValue() !== text) return null;
  try {
    const ts = (monaco as unknown as { typescript?: typeof monaco.languages.typescript }).typescript ?? monaco.languages.typescript;
    const getWorker = /\.(ts|tsx|mts|cts)$/.test(path) ? await ts.getTypeScriptWorker() : await ts.getJavaScriptWorker();
    const worker = await getWorker(model.uri as never);
    const root = (await worker.getNavigationTree(model.uri.toString())) as NavItem | undefined;
    const out: CodeSymbol[] = [];
    const walk = (items: NavItem[] | undefined, container: string | null) => {
      for (const it of items ?? []) {
        const kind = NAV_KIND[it.kind];
        if (kind && it.spans[0]) {
          const pos = model.getPositionAt(it.spans[0].start);
          const lineText = model.getLineContent(pos.lineNumber);
          out.push({ name: it.text, kind, line: pos.lineNumber, column: Math.max(1, lineText.indexOf(it.text) + 1), container });
        }
        walk(it.childItems, kind && (kind === "class" || kind === "interface" || kind === "enum") ? it.text : container);
      }
    };
    walk(root?.childItems, null);
    return out.sort((a, b) => a.line - b.line);
  } catch {
    return null;
  }
}

/** The open file's symbols and where they came from. */
export function useFileSymbols(): { path: string | null; symbols: CodeSymbol[]; source: "editor" | "parser" | "none" } {
  const activeTab = useWorkspace((s) => s.activeTab);
  const text = useWorkspace((s) => (s.activeTab ? s.buffers[s.activeTab]?.content : undefined));
  const path = activeTab ? splitKey(activeTab).path : null;
  const parsed = path && text !== undefined ? parseSymbols(path, text) : [];
  const [fromEditor, setFromEditor] = useState<{ text: string; symbols: CodeSymbol[] } | null>(null);
  useEffect(() => {
    if (!path || text === undefined) return;
    let live = true;
    const t = setTimeout(() => void monacoSymbols(path, text).then((s) => live && s && setFromEditor({ text, symbols: s })), 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [path, text]);
  if (fromEditor && fromEditor.text === text && fromEditor.symbols.length) return { path, symbols: fromEditor.symbols, source: "editor" };
  return { path, symbols: parsed, source: path && symbolLanguage(path) ? "parser" : "none" };
}

export function revealSymbol(path: string, s: CodeSymbol) {
  const { repoId } = useWorkspace.getState();
  if (repoId) useWorkspace.setState({ revealLine: { key: `${repoId}:${path}`, line: s.line, nonce: Date.now() } });
}

/** The Outline section under the Explorer's file tree. */
export function Outline() {
  const [open, toggle] = useSavedSection("outline");
  const { path, symbols, source } = useFileSymbols();
  const cursor = useWorkspace((s) => s.cursor?.line ?? 0);
  const current = symbols.findLast((s) => s.line <= cursor);
  return (
    <section aria-labelledby="outline-title" className="flex max-h-[40%] shrink-0 flex-col border-t border-border">
      <h2 id="outline-title" className="flex h-7 shrink-0 items-center">
        <button type="button" aria-expanded={open} aria-controls="outline-list" onClick={toggle} className="flex h-full w-full items-center gap-1 px-2 text-caption font-semibold tracking-[.06em] text-dim hover:text-text">
          {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
          OUTLINE
        </button>
      </h2>
      {open && (
        <div id="outline-list" className="min-h-0 overflow-auto pb-2">
          {!path ? (
            <p className="px-4 py-1.5 text-callout text-muted">Open a file to see its symbols.</p>
          ) : !symbols.length ? (
            <p className="px-4 py-1.5 text-callout text-muted">{source === "none" ? "No symbols found: this file's language has no outline here (Python, JavaScript, TypeScript, Go and Java do)." : "No symbols found in this file."}</p>
          ) : (
            <ul aria-label={`Symbols in ${path.split("/").pop()}`}>
              {symbols.map((s) => {
                const Icon = KIND_ICON[s.kind];
                return (
                  <li key={`${s.line}:${s.name}`}>
                    <button
                      type="button"
                      onClick={() => revealSymbol(path, s)}
                      aria-current={s === current ? "location" : undefined}
                      aria-label={`${s.name}, ${s.kind}${s.container ? ` in ${s.container}` : ""}, line ${s.line}`}
                      className={cn("flex h-6 w-full items-center gap-1.5 pr-3 text-left text-callout hover:bg-hover", s === current ? "bg-active text-text" : "text-muted")}
                      style={{ paddingLeft: s.container ? 28 : 14 }}
                    >
                      <Icon size={12} className={cn("shrink-0", s.kind === "class" || s.kind === "struct" ? "text-(--syntax-type)" : "text-(--syntax-function)")} aria-hidden />
                      <span className="truncate font-mono">{s.name}</span>
                      <span className={cn("ml-auto shrink-0 font-mono text-caption", s === current ? "text-muted" : "text-dim")}>{s.line}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {source === "editor" && symbols.length > 0 && <p className="sr-only">From the editor&apos;s language service.</p>}
        </div>
      )}
    </section>
  );
}
