"use client";

import { create } from "zustand";
import { emptyNav, parseNav, recordNav, renameNav, stepNav, type NavLocation, type NavReason, type NavState } from "@/lib/navHistory";
import { useApp } from "@/store/app";
import { useEditorGroups } from "@/store/editorGroups";
import { lastCursor, splitKey, useWorkspace, type FileKey } from "@/store/workspace";

// Go Back and Go Forward (Alt+Left and Alt+Right, the toolbar at the end of each tab row, a mouse's side buttons): one history per
// repository, kept in this tab's session storage so a reload keeps it. Everything that moves the view is seen here in one place:
// a change of active file below, and the editor's cursor (a finding, a search result, a blame target and Go to symbol all move it).

interface NavigationState {
  byRepo: Record<string, NavState>;
  record: (loc: NavLocation, reason: NavReason) => void;
  go: (dir: 1 | -1) => Promise<void>;
  /** A file was renamed on GitHub: its entries take the new name. */
  rename: (repoId: string, from: FileKey, to: FileKey) => void;
}

const SAVED = (repoId: string) => `cv-nav:${repoId}`;
/** Going back or forward moves the view too: that is not a new place. */
let moving = false;

function navOf(repoId: string): NavState {
  const held = useNavigation.getState().byRepo[repoId];
  if (held) return held;
  try {
    return parseNav(JSON.parse(sessionStorage.getItem(SAVED(repoId)) ?? "null"));
  } catch {
    return emptyNav();
  }
}

function keep(repoId: string, nav: NavState) {
  useNavigation.setState((s) => ({ byRepo: { ...s.byRepo, [repoId]: nav } }));
  try {
    sessionStorage.setItem(SAVED(repoId), JSON.stringify(nav));
  } catch {}
}

type Files = Pick<ReturnType<typeof useWorkspace.getState>, "tree" | "buffers">;
const pathSets = new WeakMap<Files["tree"], Set<string>>();
/** Still there: in the tree, or held with unsaved edits. (No tree yet, as during a reload: nothing can be ruled out.) */
function fileExists({ tree, buffers }: Files) {
  let paths = pathSets.get(tree);
  if (!paths) pathSets.set(tree, (paths = new Set(tree.map((f) => f.path))));
  const known = paths;
  return (key: FileKey) => !tree.length || known.has(splitKey(key).path) || !!buffers[key];
}

export const useNavigation = create<NavigationState>()((set, get) => ({
  byRepo: {},

  record: (loc, reason) => {
    const { repoId } = splitKey(loc.key);
    const nav = navOf(repoId);
    const next = recordNav(nav, loc, reason);
    if (next !== nav || !get().byRepo[repoId]) keep(repoId, next); // (after a reload, the first look reads the saved history in)
  },

  go: async (dir) => {
    const repoId = useApp.getState().activeRepoId;
    if (!repoId) return;
    const nav = navOf(repoId);
    const ws = useWorkspace.getState();
    const i = stepNav(nav, dir, fileExists(ws));
    if (i < 0) return;
    keep(repoId, { ...nav, index: i, opened: false });
    const { key, line, col } = nav.entries[i];
    const { path } = splitKey(key);
    const groups = useEditorGroups.getState();
    const inGroup = groups.groupOf(key);
    const focus = !!(document.activeElement as HTMLElement | null)?.closest?.(".monaco-editor");
    moving = true;
    let opening: Promise<void> | undefined;
    if (inGroup < 0) opening = ws.openFile(repoId, path);
    else {
      groups.focus(inGroup);
      useWorkspace.getState().setActiveTab(key);
    }
    moving = false;
    await opening?.catch(() => {});
    useWorkspace.setState({ revealLine: { key, line, col, focus, nonce: Date.now() } });
    groups.announce(`${dir < 0 ? "Went back" : "Went forward"} to ${path.slice(path.lastIndexOf("/") + 1)}, line ${line}`);
  },

  rename: (repoId, from, to) => {
    if (get().byRepo[repoId]) keep(repoId, renameNav(get().byRepo[repoId], from, to));
  },
}));

/** The editor's cursor moved. `reason` null: the text was replaced under it, which is not going anywhere. */
export function noteCursor(key: FileKey, group: number, line: number, col: number, reason: NavReason | null) {
  lastCursor.set(key, { line, col });
  if (reason && group === useEditorGroups.getState().focused && key === useWorkspace.getState().activeTab) useNavigation.getState().record({ key, line, col }, reason);
}

/** Whether Go Back (-1) or Go Forward (1) has anywhere to go in the shown repository. */
export function useCanGo(dir: 1 | -1) {
  const repoId = useApp((s) => s.activeRepoId);
  const nav = useNavigation((s) => (repoId ? s.byRepo[repoId] : undefined));
  return useWorkspace((s) => !!nav && stepNav(nav, dir, fileExists(s)) >= 0);
}

if (typeof window !== "undefined") {
  useWorkspace.subscribe((s, prev) => {
    if (!moving && s.activeTab && s.activeTab !== prev.activeTab) useNavigation.getState().record({ key: s.activeTab, line: 1, col: 1 }, "open");
  });
}
