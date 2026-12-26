"use client";

import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, FolderGit2, ListCollapse, Search, X } from "lucide-react";
import { IconButton, Skeleton, severityMeta } from "@/components/ui";
import { ancestorsOf, buildTree, type TreeNode } from "@/lib/fileTree";
import { isActive } from "@/lib/queue";
import { useSavedSection } from "@/lib/layout";
import type { Finding, ScanJob, Severity } from "@/lib/types";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";
import { splitKey, useWorkspace } from "@/store/workspace";
import { FileIcon } from "./FileIcon";
import { Outline } from "./Outline";

const SEVERITIES: Severity[] = ["critical", "high", "medium", "low", "info"];
const badgeTone: Record<Severity, string> = {
  critical: "bg-sev-critical/13 text-sev-critical",
  high: "bg-sev-high/13 text-sev-high",
  medium: "bg-sev-medium/13 text-sev-medium",
  low: "bg-sev-low/13 text-sev-low",
  info: "bg-sev-info/13 text-sev-info",
};

function worst(list: Finding[]): Severity | null {
  return SEVERITIES.find((s) => list.some((f) => f.severity === s)) ?? null;
}

// ── File tree ────────────────────────────────────────────────

function TreeRows({
  nodes,
  depth,
  expanded,
  toggle,
  onOpen,
  activePath,
  findingsByFile,
  dirty,
  forceOpen,
}: {
  nodes: TreeNode[];
  depth: number;
  expanded: Set<string>;
  toggle: (path: string) => void;
  onOpen: (path: string, preview: boolean) => void;
  activePath: string | null;
  findingsByFile: Map<string, Finding[]>;
  dirty: Set<string>;
  forceOpen: boolean;
}) {
  return (
    <>
      {nodes.map((n) => {
        const pad = { paddingLeft: 10 + depth * 14 };
        if (n.children) {
          const open = forceOpen || expanded.has(n.path);
          return (
            <li key={n.path} role="treeitem" aria-expanded={open} aria-selected={false}>
              <button
                type="button"
                onClick={() => toggle(n.path)}
                style={pad}
                className="flex h-6 w-full items-center gap-1.5 pr-2.5 text-left text-callout text-muted transition-colors hover:bg-hover hover:text-text"
              >
                {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
                <span className="truncate">{n.name}</span>
              </button>
              {open && (
                <ul role="group">
                  <TreeRows {...{ nodes: n.children, depth: depth + 1, expanded, toggle, onOpen, activePath, findingsByFile, dirty, forceOpen }} />
                </ul>
              )}
            </li>
          );
        }
        const list = findingsByFile.get(n.path) ?? [];
        const sev = worst(list);
        const active = n.path === activePath;
        const modified = dirty.has(n.path);
        return (
          <li key={n.path} role="treeitem" aria-selected={active}>
            <button
              type="button"
              data-tree-file={n.path}
              onClick={() => onOpen(n.path, true)}
              onDoubleClick={() => onOpen(n.path, false)}
              style={pad}
              title={n.path}
              className={cn(
                "flex h-6 w-full items-center gap-1.5 pr-2.5 text-left text-callout transition-colors",
                active ? "bg-accent/12 text-text shadow-[inset_2px_0_0_var(--accent)]" : "text-muted hover:bg-hover hover:text-text",
              )}
            >
              <span className="w-3 shrink-0" aria-hidden />
              <FileIcon name={n.name} />
              <span className={cn("min-w-0 flex-1 truncate", modified && "text-sev-medium")}>{n.name}</span>
              {sev && (
                <span
                  className={cn("h-4 min-w-4 rounded-full px-1 text-center font-mono text-caption leading-4 font-medium", badgeTone[sev])}
                  aria-label={`${list.length} ${list.length === 1 ? "finding" : "findings"}, worst ${severityMeta[sev].label}`}
                >
                  {list.length}
                </span>
              )}
              {modified && (
                <span className="font-mono text-caption font-medium text-sev-medium" aria-label="modified">
                  M
                </span>
              )}
            </button>
          </li>
        );
      })}
    </>
  );
}

// ── Queue ────────────────────────────────────────────────────

const queueDot: Record<ScanJob["status"], string> = {
  queued: "bg-muted",
  waiting_local: "bg-muted",
  cloning: "bg-muted",
  reviewing: "bg-ai",
  security: "bg-warning",
  validating: "bg-info",
  done: "bg-success",
  failed: "bg-error",
  cancelled: "bg-dim",
};
const queueLabel = (j: ScanJob) =>
  j.status === "security" ? `scan ${Math.floor(j.progress)}%`
  : j.status === "reviewing" ? "review"
  : j.status === "validating" ? `validate ${Math.floor(j.progress)}%`
  : j.status === "waiting_local" ? "waiting for local model"
  : j.status;

function QueueList() {
  const repos = useApp((s) => s.repos);
  const queue = useApp((s) => s.queue);
  const activeRepoId = useApp((s) => s.activeRepoId);
  const setActiveRepo = useApp((s) => s.setActiveRepo);
  // Latest job per repo, other than the one open in the editor.
  const items = repos
    .filter((r) => r.id !== activeRepoId)
    .map((r) => ({ repo: r, job: queue.findLast((j) => j.repoId === r.id) }))
    .filter((x): x is { repo: (typeof repos)[number]; job: ScanJob } => Boolean(x.job));

  const [open, toggle] = useSavedSection("queue");
  return (
    <section aria-labelledby="queue-h" className={cn("shrink-0 border-t border-border", open && "pb-2")}>
      <h2 id="queue-h" className="flex h-7 items-center">
        <button type="button" aria-expanded={open} aria-controls="queue-list" onClick={toggle} className="flex h-full w-full items-center gap-1 px-2 text-caption font-semibold tracking-[.06em] text-dim hover:text-text">
          {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
          QUEUE
          <span className="ml-auto pr-1 font-mono tracking-normal">{items.length}</span>
        </button>
      </h2>
      <ul id="queue-list" hidden={!open} className="max-h-40 overflow-auto">
        {items.map(({ repo, job }) => (
          <li key={repo.id}>
            <button
              type="button"
              onClick={() => setActiveRepo(repo.id)}
              title={`Open ${repo.fullName} in the workspace`}
              className="flex h-6.5 w-full items-center gap-2 px-3 text-left font-mono text-callout text-muted transition-colors hover:bg-hover hover:text-text"
            >
              <span className={cn("size-1.75 shrink-0 rounded-full", queueDot[job.status], isActive(job) && "animate-pulse")} aria-hidden />
              <span className="min-w-0 flex-1 truncate">{repo.fullName}</span>
              <span className="shrink-0 font-sans text-caption text-dim">{queueLabel(job)}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ── Explorer ─────────────────────────────────────────────────

export function Explorer() {
  const repos = useApp((s) => s.repos);
  const activeRepoId = useApp((s) => s.activeRepoId);
  const tree = useWorkspace((s) => s.tree);
  const status = useWorkspace((s) => s.status);
  const findings = useWorkspace((s) => s.findings);
  const buffers = useWorkspace((s) => s.buffers);
  const activeTab = useWorkspace((s) => s.activeTab);
  const openFile = useWorkspace((s) => s.openFile);
  const [query, setQuery] = useState("");
  // Explicit folder toggles; folders without one fall back to the default below.
  const [toggled, setToggled] = useState<Map<string, boolean>>(new Map());
  const [searching, setSearching] = useState(false);

  // Reveal in Explorer: the folders down to the file open, past a filter or a folder closed by hand, and the file takes the focus.
  const reveal = useWorkspace((s) => s.revealInExplorer);
  const [seenReveal, setSeenReveal] = useState(reveal);
  if (reveal !== seenReveal) {
    setSeenReveal(reveal);
    if (reveal) {
      setQuery("");
      setToggled((t) => new Map([...t, ...ancestorsOf(reveal.path).map((p) => [p, true] as const)]));
    }
  }
  useEffect(() => {
    if (!reveal) return;
    const id = requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(`[data-tree-file="${CSS.escape(reveal.path)}"]`);
      row?.scrollIntoView({ block: "nearest" });
      row?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [reveal]);

  const repo = repos.find((r) => r.id === activeRepoId);
  const activePath = activeTab && splitKey(activeTab).repoId === activeRepoId ? splitKey(activeTab).path : null;

  // Default: top-level folders and the folders that have led to the active file are open. They stay open when it moves on: rows that
  // shifted between the two clicks of a double-click would take the second click to another file.
  const [followed, setFollowed] = useState<string[]>([]);
  const toFollow = activePath ? ancestorsOf(activePath).filter((p) => !followed.includes(p)) : [];
  if (toFollow.length) setFollowed([...followed, ...toFollow]);
  const expanded = useMemo(() => {
    const open = new Set<string>(tree.filter((f) => f.path.includes("/")).map((f) => f.path.split("/")[0]));
    followed.forEach((p) => open.add(p));
    for (const [path, isOpen] of toggled) {
      if (isOpen) open.add(path);
      else open.delete(path);
    }
    return open;
  }, [tree, followed, toggled]);

  const q = query.trim().toLowerCase();
  const nodes = useMemo(() => buildTree(tree.map((f) => f.path).filter((p) => !q || p.toLowerCase().includes(q))), [tree, q]);
  const findingsByFile = useMemo(() => {
    const m = new Map<string, Finding[]>();
    for (const f of findings) if (f.status === "open") m.set(f.filePath, [...(m.get(f.filePath) ?? []), f]);
    return m;
  }, [findings]);
  const dirty = useMemo(
    () => new Set(Object.values(buffers).filter((b) => b.repoId === activeRepoId && b.content !== b.saved).map((b) => b.path)),
    [buffers, activeRepoId],
  );
  const toggle = (path: string) => setToggled((prev) => new Map(prev).set(path, !expanded.has(path)));
  const collapseAll = () =>
    setToggled(new Map(tree.flatMap((f) => ancestorsOf(f.path)).map((p) => [p, false] as const)));

  return (
    <aside aria-label="Explorer" className="glass-base flex h-full flex-col">
      <div className="flex h-8 shrink-0 items-center gap-1 pr-2 pl-3">
        <h2 className="text-caption font-semibold tracking-[.06em] text-dim">EXPLORER</h2>
        <span className="ml-auto flex">
          <IconButton icon={Search} label="Filter files" size="sm" active={searching} onClick={() => setSearching((v) => !v)} />
          <IconButton icon={ListCollapse} label="Collapse folders" size="sm" onClick={collapseAll} />
        </span>
      </div>
      {searching && (
        <div className="mx-2.5 mb-1.5 flex h-7 shrink-0 items-center gap-1.5 rounded-sm border border-border-strong bg-bg px-2 focus-within:border-focus">
          <Search size={12} className="text-dim" aria-hidden />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && (setQuery(""), setSearching(false))}
            placeholder="Filter files…"
            aria-label="Filter files"
            className="min-w-0 flex-1 bg-transparent text-callout text-text outline-none placeholder:text-dim"
          />
          {query && (
            <button type="button" aria-label="Clear filter" onClick={() => setQuery("")} className="text-dim hover:text-text">
              <X size={12} aria-hidden />
            </button>
          )}
        </div>
      )}
      <div className="flex h-6 shrink-0 items-center gap-1.5 px-2.5 font-mono text-caption font-semibold text-text">
        <FolderGit2 size={13} className="text-muted" aria-hidden />
        <span className="truncate">{repo?.name ?? "—"}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {status === "loading" || status === "idle" ? (
          <div className="flex flex-col gap-2 px-4 py-2" role="status" aria-busy="true" aria-label="Loading files">
            {Array.from({ length: 9 }, (_, i) => (
              <Skeleton key={i} className="h-3" />
            ))}
          </div>
        ) : nodes.length === 0 ? (
          <p className="px-4 py-3 text-callout text-muted">{q ? `No files match “${query}”.` : status === "unscanned" ? "Not scanned yet, so no files are loaded." : "No files."}</p>
        ) : (
          <ul role="tree" aria-label={`${repo?.name ?? "Repository"} files`} className="pb-2">
            <TreeRows
              nodes={nodes}
              depth={1}
              expanded={expanded}
              toggle={toggle}
              onOpen={(path, preview) => activeRepoId && openFile(activeRepoId, path, { preview })}
              activePath={activePath}
              findingsByFile={findingsByFile}
              dirty={dirty}
              forceOpen={Boolean(q)}
            />
          </ul>
        )}
      </div>
      <Outline />
      <QueueList />
    </aside>
  );
}

