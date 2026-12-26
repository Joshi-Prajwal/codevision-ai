"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { CaseSensitive, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Ellipsis, Regex, Search, WholeWord } from "lucide-react";
import { IconButton } from "@/components/ui";
import type { SearchResult } from "@/lib/types";
import * as api from "@/services/api";
import { useApp } from "@/store/app";
import { useWorkspace } from "@/store/workspace";
import { FileIcon } from "./FileIcon";

// Search across the repository (Ctrl+Shift+F): text or a regular expression, match case, whole word, files to include and
// exclude. It runs on the server against the scanned copy the workspace shows (the branch and commit are said), with its
// limits said when they apply. Results are a tree: a file per row with its count, its matches under it; arrow keys move,
// Right/Left open and close a file, Enter opens the match at its line.

const field = "h-7.5 w-full min-w-0 rounded-sm border border-border bg-bg px-2 text-callout text-text outline-none placeholder:text-dim focus-visible:border-focus";
const kb = (n: number) => `${Math.round(n / 1024)} KB`;

type Row = { kind: "file"; path: string; count: number } | { kind: "match"; path: string; index: number };

export function SearchView() {
  const repoId = useApp((s) => s.activeRepoId);
  const repo = useApp((s) => s.repos.find((r) => r.id === s.activeRepoId));
  const [query, setQuery] = useState("");
  const [regex, setRegex] = useState(false);
  const [matchCase, setMatchCase] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [include, setInclude] = useState("");
  const [exclude, setExclude] = useState("");
  const [result, setResult] = useState<SearchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  // Ctrl+Shift+F focuses the query (the command sets this flag when the view opens or is already open).
  const focusNonce = useWorkspace((s) => s.searchFocus);
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusNonce]);

  // Debounced: a search starts when typing pauses; a newer search replaces an older answer.
  useEffect(() => {
    if (!repoId || !query.trim()) return;
    const n = ++seq.current;
    const t = setTimeout(() => {
      setBusy(true);
      api.searchRepository(repoId, { query, regex, matchCase, wholeWord, include, exclude }).then(
        (r) => {
          if (n !== seq.current) return;
          setResult(r);
          setError(null);
          setCollapsed(new Set());
          setBusy(false);
        },
        (e: unknown) => {
          if (n !== seq.current) return;
          setResult(null);
          setError(e instanceof Error ? e.message : "The search failed.");
          setBusy(false);
        },
      );
    }, 350);
    return () => clearTimeout(t);
  }, [repoId, query, regex, matchCase, wholeWord, include, exclude]);
  const shown = query.trim() ? result : null;
  const shownError = query.trim() ? error : null;

  const open = (path: string, line: number) => {
    if (!repoId) return;
    const ws = useWorkspace.getState();
    void ws.openFile(repoId, path, { preview: true }).then(() => useWorkspace.setState({ revealLine: { key: `${repoId}:${path}`, line, nonce: Date.now() } }));
  };

  // The tree's visible rows, in order (for the keyboard).
  const rows: Row[] = (shown?.files ?? []).flatMap((f) => [
    { kind: "file" as const, path: f.path, count: f.count },
    ...(collapsed.has(f.path) ? [] : f.matches.map((_, index) => ({ kind: "match" as const, path: f.path, index }))),
  ]);
  const keyOf = (r: Row) => (r.kind === "file" ? `f:${r.path}` : `m:${r.path}:${r.index}`);
  const current = rows.findIndex((r) => keyOf(r) === focusKey);
  const focusRow = (i: number) => {
    const r = rows[Math.max(0, Math.min(rows.length - 1, i))];
    if (!r) return;
    setFocusKey(keyOf(r));
    requestAnimationFrame(() => treeRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(keyOf(r))}"]`)?.focus());
  };
  const toggle = (path: string, open?: boolean) =>
    setCollapsed((c) => {
      const next = new Set(c);
      if (open ?? next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  const onTreeKey = (e: KeyboardEvent) => {
    const i = current < 0 ? 0 : current;
    const r = rows[i];
    if (!r) return;
    const handled = () => e.preventDefault();
    if (e.key === "ArrowDown") return handled(), focusRow(i + 1);
    if (e.key === "ArrowUp") return handled(), focusRow(i - 1);
    if (e.key === "Home") return handled(), focusRow(0);
    if (e.key === "End") return handled(), focusRow(rows.length - 1);
    if (e.key === "ArrowRight" && r.kind === "file") return handled(), collapsed.has(r.path) ? toggle(r.path, true) : focusRow(i + 1);
    if (e.key === "ArrowLeft") {
      handled();
      if (r.kind === "file") return toggle(r.path, false);
      return focusRow(rows.findIndex((x) => x.kind === "file" && x.path === r.path));
    }
    if (e.key === "Enter" || e.key === " ") {
      handled();
      if (r.kind === "file") return toggle(r.path);
      const m = shown?.files.find((f) => f.path === r.path)?.matches[r.index];
      if (m) open(r.path, m.line);
    }
  };

  if (!repoId || !repo) return <p className="px-4 py-6 text-body text-muted">Open a repository to search it.</p>;

  const skipped = shown?.skipped;
  const skippedText = skipped
    ? [
        skipped.binary && `${skipped.binary} binary`,
        skipped.vendored && `${skipped.vendored} vendored or minified`,
        skipped.tooLarge.length && `${skipped.tooLarge.length} over ${kb(shown!.limits.maxFileBytes)} (${skipped.tooLarge.slice(0, 3).join(", ")}${skipped.tooLarge.length > 3 ? "…" : ""})`,
        skipped.unreadable && `${skipped.unreadable} unreadable`,
      ].filter(Boolean)
    : [];
  const toggles = [
    { label: "Match case", icon: CaseSensitive, on: matchCase, set: setMatchCase },
    { label: "Match whole word", icon: WholeWord, on: wholeWord, set: setWholeWord },
    { label: "Use regular expression", icon: Regex, on: regex, set: setRegex },
  ];

  return (
    <aside aria-label="Search" className="flex h-full min-h-0 flex-col bg-surface">
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border pr-1.5 pl-4">
        <h2 className="text-caption font-semibold tracking-[.06em] text-muted uppercase">Search</h2>
        <IconButton
          icon={collapsed.size ? ChevronsUpDown : ChevronsDownUp}
          size="sm"
          label={collapsed.size ? "Expand all" : "Collapse all"}
          disabled={!shown?.files.length}
          onClick={() => setCollapsed(collapsed.size ? new Set() : new Set(shown?.files.map((f) => f.path)))}
        />
      </div>
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-border px-3 py-2.5">
        <div className="flex items-center gap-1 rounded-sm border border-border bg-bg pr-0.5 focus-within:border-focus">
          <Search size={13} className="ml-2 shrink-0 text-dim" aria-hidden />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" && rows.length) {
                e.preventDefault();
                focusRow(0);
              }
            }}
            placeholder="Search"
            aria-label="Search the repository"
            aria-describedby="search-status"
            spellCheck={false}
            className="h-7.5 min-w-0 flex-1 bg-transparent px-1 text-callout text-text outline-none placeholder:text-dim"
          />
          {toggles.map((t) => (
            <IconButton key={t.label} icon={t.icon} size="sm" label={t.label} active={t.on} onClick={() => t.set((v) => !v)} />
          ))}
        </div>
        <button
          type="button"
          aria-expanded={filesOpen}
          aria-controls="search-files"
          onClick={() => setFilesOpen((o) => !o)}
          className="flex items-center gap-1 self-end rounded-xs px-1 text-caption text-muted hover:text-text"
        >
          <Ellipsis size={13} aria-hidden />
          Files to include and exclude
        </button>
        {filesOpen && (
          <div id="search-files" className="flex flex-col gap-1.5">
            <input value={include} onChange={(e) => setInclude(e.target.value)} placeholder="Files to include (e.g. src/**/*.py, *.ts)" aria-label="Files to include" spellCheck={false} className={field} />
            <input value={exclude} onChange={(e) => setExclude(e.target.value)} placeholder="Files to exclude (e.g. tests, *.min.js)" aria-label="Files to exclude" spellCheck={false} className={field} />
          </div>
        )}
      </div>

      <div id="search-status" aria-live="polite" className="shrink-0 px-4 pt-2 text-caption leading-relaxed text-muted">
        {!query.trim() ? (
          <span>
            Searches {repo.fullName} as scanned{repo.commit ? ` (${repo.viewedBranch ?? repo.defaultBranch} @ ${repo.commit})` : ""}. Secrets are masked first.
          </span>
        ) : busy && !shown && !shownError ? (
          <span>Searching…</span>
        ) : shownError ? (
          <span role="alert" className="text-error">
            {shownError}
          </span>
        ) : shown ? (
          <>
            <span className="text-text">
              {shown.total ? `${shown.total.toLocaleString()} ${shown.total === 1 ? "result" : "results"} in ${shown.files.length} ${shown.files.length === 1 ? "file" : "files"}` : "No results"}
            </span>
            {shown.truncated && <span> · stopped at {shown.limits.maxResults.toLocaleString()} results: narrow the search</span>}
            <span>
              {" "}
              · {shown.searched} files searched in {shown.branch}
              {shown.commit && ` @ ${shown.commit}`}
              {!LIVE && shown.sample && " (sample)"}
            </span>
            {skippedText.length > 0 && <span className="block text-dim">Skipped: {skippedText.join(", ")}.</span>}
            {busy && <span className="block text-dim">Updating…</span>}
          </>
        ) : null}
      </div>

      <div ref={treeRef} role="tree" aria-label="Search results" onKeyDown={onTreeKey} className="min-h-0 flex-1 overflow-auto py-1.5">
        {shown?.files.map((f) => {
          const isOpen = !collapsed.has(f.path);
          const name = f.path.split("/").pop()!;
          const dir = f.path.slice(0, -name.length - 1);
          const fileKey = `f:${f.path}`;
          return (
            <div key={f.path} role="none">
              <div
                role="treeitem"
                aria-level={1}
                aria-expanded={isOpen}
                aria-selected={focusKey === fileKey}
                aria-label={`${f.path}, ${f.count} ${f.count === 1 ? "match" : "matches"}`}
                data-key={fileKey}
                tabIndex={focusKey === fileKey || (!focusKey && f === shown.files[0]) ? 0 : -1}
                onFocus={() => setFocusKey(fileKey)}
                onClick={() => toggle(f.path)}
                className="flex h-6.5 cursor-pointer items-center gap-1 pr-3 pl-2 text-callout outline-none hover:bg-hover focus-visible:bg-active focus-visible:ring-1 focus-visible:ring-focus focus-visible:ring-inset"
              >
                {isOpen ? <ChevronDown size={13} className="shrink-0 text-dim" aria-hidden /> : <ChevronRight size={13} className="shrink-0 text-dim" aria-hidden />}
                <FileIcon name={name} />
                <span className="truncate">{name}</span>
                {dir && <span className="truncate text-caption text-dim">{dir}</span>}
                <span className="ml-auto shrink-0 rounded-full bg-elevated px-1.5 font-mono text-caption text-muted">{f.count}</span>
              </div>
              {isOpen && (
                <div role="group">
                  {f.matches.map((m, i) => {
                    const key = `m:${f.path}:${i}`;
                    return (
                      <div
                        key={key}
                        role="treeitem"
                        aria-level={2}
                        aria-selected={focusKey === key}
                        aria-label={`Line ${m.line}: ${m.preview.trim()}`}
                        data-key={key}
                        tabIndex={focusKey === key ? 0 : -1}
                        onFocus={() => setFocusKey(key)}
                        onClick={() => open(f.path, m.line)}
                        className="flex h-6 cursor-pointer items-center gap-2 pr-3 pl-9 font-mono text-callout whitespace-pre outline-none hover:bg-hover focus-visible:bg-active focus-visible:ring-1 focus-visible:ring-focus focus-visible:ring-inset"
                      >
                        <span className="w-8 shrink-0 text-right text-caption text-dim">{m.line}</span>
                        <span className="min-w-0 truncate text-muted">
                          {m.preview.slice(0, m.start).trimStart()}
                          <mark className="rounded-xs bg-accent/30 text-text">{m.preview.slice(m.start, m.end)}</mark>
                          {m.preview.slice(m.end)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
}

