"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronRight, FileCode2, Pin, X } from "lucide-react";
import { ContextMenu, EmptyState, IconButton, Skeleton } from "@/components/ui";
import { symbolAt } from "@/lib/fileTree";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";
import { MAX_GROUPS, useEditorGroups } from "@/store/editorGroups";
import { useSettings } from "@/store/settings";
import { splitKey, useWorkspace, type FileKey } from "@/store/workspace";
import dynamic from "next/dynamic";
import { EditorSkeleton } from "@/components/states";

// Monaco is heavy and browser-only: load it on demand, never on the server.
const CodeEditor = dynamic(() => import("./CodeEditor").then((m) => m.CodeEditor), { ssr: false, loading: () => <EditorSkeleton /> });
import { BlameBar } from "./Blame";
import { CompareDialog } from "./CompareDialog";
import { CloseEditorsDialog, OpenedEditorsDialog } from "./EditorDialogs";
import { EditorToolbar } from "./EditorToolbar";
import { FileIcon } from "./FileIcon";
import { tabMenuItems } from "./tabMenu";
import { ExternalChange } from "./ExternalChange";
import { FreshnessBar } from "./FreshnessBar";
import { UntrustedNotice } from "./UntrustedNotice";

const DRAG_TYPE = "application/x-codevision-tab";

/** One editor group's open files. Tabs can be dragged to another group's strip (or moved with a command). */
function Tabs({ index, tabs, active, preview, pinned, grouped }: { index: number; tabs: FileKey[]; active: FileKey | null; preview: FileKey | null; pinned: FileKey[]; grouped: boolean }) {
  const buffers = useWorkspace((s) => s.buffers);
  const { focus, moveTab, close } = useEditorGroups.getState();
  const count = useEditorGroups((s) => s.groups.length);
  const router = useRouter();
  const listRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ key: FileKey; x: number; y: number } | null>(null);

  // The active tab is always in view, and a soft edge shows on the side that has more tabs. (Set on the element: scrolling renders nothing.)
  const edges = () => {
    const el = listRef.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    el.dataset.fade = [left && "start", right && "end"].filter(Boolean).join(" ");
  };
  useLayoutEffect(() => {
    const el = listRef.current;
    const tab = active ? document.getElementById(`tab-${index}-${active}`)?.parentElement : null;
    if (el && tab) {
      if (tab.offsetLeft < el.scrollLeft) el.scrollLeft = tab.offsetLeft;
      else if (tab.offsetLeft + tab.offsetWidth > el.scrollLeft + el.clientWidth) el.scrollLeft = tab.offsetLeft + tab.offsetWidth - el.clientWidth;
    }
    edges();
  }, [active, tabs.length, index]);
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const seen = new ResizeObserver(edges);
    seen.observe(el);
    return () => seen.disconnect();
  }, []);

  const select = (key: FileKey) => {
    focus(index);
    useWorkspace.getState().setActiveTab(key);
  };
  const closeTab = (key: FileKey) => {
    focus(index);
    useEditorGroups.getState().closeEditors([key]);
  };
  const openMenu = (key: FileKey, x: number, y: number) => {
    focus(index);
    setMenu({ key, x, y });
  };
  const closeMenu = (refocus: boolean) => {
    const key = menu?.key;
    setMenu(null);
    // (not when the item took the work elsewhere: Split Right focused the new group)
    if (refocus && useEditorGroups.getState().focused === index)
      requestAnimationFrame(() => (document.getElementById(`tab-${index}-${key}`) ?? document.getElementById(`tab-${index}-${useEditorGroups.getState().group(index).active}`))?.focus());
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const i = tabs.indexOf(active ?? "");
    const next = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : null;
    if (next === null || e.altKey) return; // (Alt+Left is Go Back)
    e.preventDefault();
    const key = tabs[(next + tabs.length) % tabs.length];
    select(key);
    document.getElementById(`tab-${index}-${key}`)?.focus();
  };

  return (
    <div className="glass-base relative z-(--z-raised) flex h-9 shrink-0 border-b border-border">
      <div
        ref={listRef}
        onScroll={edges}
        role="tablist"
        aria-label={grouped ? `Open files, group ${index + 1}` : "Open files"}
        onKeyDown={onKeyDown}
        onDragOver={(e) => e.dataTransfer.types.includes(DRAG_TYPE) && e.preventDefault()}
        onDrop={(e) => {
          const raw = e.dataTransfer.getData(DRAG_TYPE);
          if (!raw) return;
          e.preventDefault();
          const { key, from } = JSON.parse(raw) as { key: FileKey; from: number };
          moveTab(key, from, index);
        }}
        className="tab-scroller relative flex min-w-0 flex-1 overflow-x-auto [scrollbar-width:none]"
      >
        {tabs.map((key) => {
          const { path } = splitKey(key);
          const name = path.slice(path.lastIndexOf("/") + 1);
          const b = buffers[key];
          const dirty = Boolean(b && b.content !== b.saved);
          const on = key === active;
          const isPreview = key === preview;
          const isPinned = pinned.includes(key);
          return (
            <div
              key={key}
              draggable={grouped || count < MAX_GROUPS}
              onDragStart={(e) => {
                e.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ key, from: index }));
                e.dataTransfer.effectAllowed = "move";
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                openMenu(key, e.clientX, e.clientY);
              }}
              onMouseDown={(e) => e.button === 1 && e.preventDefault() /* not the browser's autoscroll */}
              onAuxClick={(e) => e.button === 1 && closeTab(key)}
              className={cn(
                "group flex h-9 shrink-0 animate-fade items-center gap-2 border-r border-border pr-2 pl-3.5 text-callout transition-colors",
                on ? "bg-bg text-text shadow-[inset_0_1px_0_var(--accent)]" : "text-muted hover:bg-hover hover:text-text",
              )}
            >
              <button
                id={`tab-${index}-${key}`}
                type="button"
                role="tab"
                aria-selected={on}
                tabIndex={on ? 0 : -1}
                title={[path, isPinned && "pinned", isPreview && "preview"].filter(Boolean).join(", ")}
                aria-keyshortcuts="Alt+W"
                aria-haspopup="menu"
                onClick={() => select(key)}
                onKeyDown={(e) => {
                  if (e.key !== "ContextMenu" && !(e.key === "F10" && e.shiftKey)) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const r = e.currentTarget.getBoundingClientRect();
                  openMenu(key, r.left, r.bottom);
                }}
                className="flex h-full items-center gap-2 outline-none focus-visible:underline"
              >
                {isPinned && <Pin size={11} className="shrink-0 text-muted" aria-hidden />}
                <FileIcon name={name} />
                <span className={cn(isPreview && "italic")}>{name}</span>
                {dirty && <span className="sr-only">(modified)</span>}
              </button>
              {/* Not a tab, so kept out of the tablist's accessibility tree; keyboard users close with Alt+W. */}
              <button
                type="button"
                tabIndex={-1}
                aria-hidden
                title="Close (Alt+W)"
                onClick={() => closeTab(key)}
                className="relative flex size-4 items-center justify-center rounded-xs text-muted hover:bg-hover hover:text-text"
              >
                {dirty && <span className="absolute size-1.75 rounded-full bg-text transition-opacity group-hover:opacity-0" aria-hidden />}
                <X size={12} className={cn("transition-opacity", dirty ? "opacity-0 group-hover:opacity-100" : on ? "opacity-100" : "opacity-0 group-hover:opacity-100")} aria-hidden />
              </button>
            </div>
          );
        })}
      </div>
      <div className="flex shrink-0 items-center gap-0.5 px-1 max-sm:gap-5 max-sm:px-2.5"> {/* (room for 44 px hit areas on a phone) */}
        <EditorToolbar index={index} grouped={grouped} hasActive={!!active} />
        {grouped && <IconButton icon={X} size="sm" label={`Close group ${index + 1}`} onClick={() => close(index)} />}
      </div>
      {menu && tabs.includes(menu.key) && <ContextMenu label={`Tab ${splitKey(menu.key).path.split("/").pop()}`} items={tabMenuItems(menu.key, router)} x={menu.x} y={menu.y} onClose={closeMenu} />}
    </div>
  );
}

function Breadcrumb() {
  const repos = useApp((s) => s.repos);
  const activeTab = useWorkspace((s) => s.activeTab);
  const buffers = useWorkspace((s) => s.buffers);
  const cursor = useWorkspace((s) => s.cursor);
  if (!activeTab) return null;
  const { repoId, path } = splitKey(activeTab);
  const repo = repos.find((r) => r.id === repoId);
  const symbol = buffers[activeTab] && cursor ? symbolAt(buffers[activeTab].content, cursor.line) : null;
  const parts = [repo?.name ?? repoId, ...path.split("/")];
  return (
    <nav aria-label="File path" className="flex h-6.5 shrink-0 items-center gap-1.5 overflow-hidden bg-bg px-4 font-mono text-callout whitespace-nowrap text-dim">
      {parts.map((p, i) => (
        <span key={i} className="flex items-center gap-1.5">
          {i > 0 && <ChevronRight size={11} aria-hidden />}
          <span className={i === parts.length - 1 ? "text-muted" : undefined}>{p}</span>
        </span>
      ))}
      {symbol && (
        <>
          <ChevronRight size={11} aria-hidden />
          <span className="text-muted">{symbol}</span>
        </>
      )}
    </nav>
  );
}

const Loading = ({ label }: { label?: string }) => (
  <div className="flex flex-col gap-2 p-4" role="status" aria-busy="true" aria-label={label}>
    {Array.from({ length: 16 }, (_, i) => (
      <Skeleton key={i} className="h-3" />
    ))}
  </div>
);

/** One editor group: its tabs, and its active file in an editor (the breadcrumb and blame bar follow the focused group). */
function GroupPane({ index }: { index: number }) {
  const activeRepoId = useApp((s) => s.activeRepoId);
  const focused = useEditorGroups((s) => s.focused);
  const count = useEditorGroups((s) => s.groups.length);
  const stored = useEditorGroups((s) => s.groups[index]);
  const liveTabs = useWorkspace((s) => s.tabs);
  const liveActive = useWorkspace((s) => s.activeTab);
  const livePreview = useWorkspace((s) => s.preview);
  const livePinned = useWorkspace((s) => s.pinned);
  const status = useWorkspace((s) => s.status);
  const isFocused = index === focused;
  const tabs = isFocused ? liveTabs.filter((k) => splitKey(k).repoId === activeRepoId) : (stored?.tabs ?? []);
  const active = isFocused ? (liveActive && splitKey(liveActive).repoId === activeRepoId ? liveActive : null) : (stored?.active ?? null);
  const buffer = useWorkspace((s) => (active ? s.buffers[active] : undefined));
  const breadcrumbs = useSettings((s) => s["workbench.breadcrumbs.enabled"]);
  const grouped = count > 1;

  // A group opened from a remembered layout loads its file when shown.
  useEffect(() => {
    if (active && !buffer) void useWorkspace.getState().loadBuffer(active);
  }, [active, buffer]);

  return (
    <section
      aria-label={grouped ? `Editor group ${index + 1}${isFocused ? " (focused)" : ""}` : "Editor"}
      data-group={index}
      onFocusCapture={() => !isFocused && useEditorGroups.getState().focus(index)}
      onPointerDownCapture={() => !isFocused && useEditorGroups.getState().focus(index)}
      className={cn("flex min-h-0 min-w-0 flex-1 flex-col", grouped && "border-border not-first:border-l max-md:not-first:border-t max-md:not-first:border-l-0", grouped && isFocused && "shadow-[inset_0_2px_0_var(--accent)]")}
    >
      <Tabs index={index} tabs={tabs} active={active} preview={isFocused ? livePreview : (stored?.preview ?? null)} pinned={isFocused ? livePinned : (stored?.pinned ?? [])} grouped={grouped} />
      {/* The tab strip is glass over the shell's backdrop; everything under it, where code is read, is solid. */}
      <div className="flex min-h-0 flex-1 flex-col bg-bg">
        {isFocused && active && buffer && <ExternalChange fileKey={active} />}
        {isFocused && active && breadcrumbs && <Breadcrumb />}
        {isFocused && active && buffer && <BlameBar repoId={buffer.repoId} path={buffer.path} dirty={buffer.content !== buffer.saved} />}
        <div className="min-h-0 flex-1">
          {status === "loading" && !active ? (
            <Loading label="Loading repository" />
          ) : active && buffer ? (
            <CodeEditor key={active} fileKey={active} buffer={buffer} group={index} />
          ) : active ? (
            <Loading />
          ) : (
            <EmptyState icon={FileCode2} title="No file open" description="Pick a file in the explorer, or select a finding to jump to its line." className="h-full" />
          )}
        </div>
      </div>
    </section>
  );
}

export function EditorArea() {
  const activeRepoId = useApp((s) => s.activeRepoId);
  const count = useEditorGroups((s) => s.groups.length);
  const focused = useEditorGroups((s) => s.focused);
  const focusedTabs = useWorkspace((s) => s.tabs.filter((k) => splitKey(k).repoId === activeRepoId).length);
  const said = useEditorGroups((s) => s.said);

  useEffect(() => useEditorGroups.getState().switchRepo(activeRepoId), [activeRepoId]);
  // Closing the last file of a group closes the group (one group always stays).
  useEffect(() => {
    if (count > 1 && focusedTabs === 0) useEditorGroups.getState().close(focused);
  }, [count, focusedTabs, focused]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <UntrustedNotice />
      <FreshnessBar />
      <div className="flex min-h-0 flex-1 max-md:flex-col">
        {Array.from({ length: count }, (_, i) => (
          <GroupPane key={i} index={i} />
        ))}
      </div>
      <CompareDialog />
      <CloseEditorsDialog />
      <OpenedEditorsDialog />
      <p data-editor-said className="sr-only" aria-live="polite">
        {said}
      </p>
    </div>
  );
}
