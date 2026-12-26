"use client";

import { create } from "zustand";
import { toast } from "@/components/ui/Toast";
import { closeTabs, lockedTarget, parseMarks, pinTab, pushClosed, restoreTabs, savedTargets, unpinTab, unsavedAmong, type ClosedEditor, type TabSet } from "@/lib/editorTabs";
import { useApp } from "@/store/app";
import { useSettings } from "@/store/settings";
import { lastCursor, splitKey, useWorkspace, type FileKey } from "@/store/workspace";

// Split editor: up to three editor groups side by side for the active repository. The focused group IS the workspace's
// own tabs, active tab, preview tab and pinned tabs (so everything that reads "the open file" follows the focused group); the
// others are kept here. The layout (each group's tabs, marks and lock, and which is focused) is remembered per repository in
// this browser.

export const MAX_GROUPS = 3;

export interface Group extends TabSet {
  /** Files opened from outside go to another group. */
  locked?: boolean;
  /** The last editors closed here, newest last (for Reopen Closed Editor; kept for this session). */
  closed?: ClosedEditor[];
}

/** all: Close All (asks about pinned tabs too). some: Close Others, Close to the Right. one: a single tab, without a toast. */
export type CloseKind = "all" | "some" | "one";

/** A close that is waiting for an answer: nothing has been closed yet. */
export interface PendingClose {
  keys: FileKey[];
  kind: CloseKind;
  /** The closing tabs with unsaved edits only this group shows. */
  unsaved: FileKey[];
  /** The pinned tabs Close All would close. */
  pinned: FileKey[];
}

const EMPTY: Group = { tabs: [], active: null, preview: null, pinned: [] };

interface GroupsState {
  repoId: string | null;
  /** Every group, in order. The focused one's tabs and marks are stale: their live state is the workspace's. */
  groups: Group[];
  focused: number;
  /** A group's tabs and marks, live for the focused one. */
  group: (i: number) => Group;
  split: () => void;
  focus: (i: number) => void;
  close: (i: number) => void;
  moveTab: (key: FileKey, from: number, to: number) => void;
  /** A file was renamed on GitHub: every group's tab (and active file) of it takes the new name. */
  renameKey: (from: FileKey, to: FileKey) => void;
  /** The workspace switched repository: keep this one's layout, take that one's (from memory, else this browser). */
  switchRepo: (repoId: string | null) => void;
  /** The first time a repository is shown: its remembered layout, if any (true when restored). */
  restore: (repoId: string) => boolean;
  /** The group showing a file, the focused one first, or -1. */
  groupOf: (key: FileKey) => number;
  /** What the last editor action did, read out politely. */
  said: string;
  announce: (text: string) => void;
  /** Close tabs of the focused group, no questions asked (their unsaved edits stay in memory, as one tab's close button leaves them). */
  closeEditors: (keys: FileKey[]) => void;
  /** Close tabs of the focused group, asking first when unsaved edits (or, for Close All, pinned tabs) are among them. */
  requestClose: (keys: FileKey[], kind: CloseKind) => void;
  pendingClose: PendingClose | null;
  answerClose: (answer: "save" | "discard" | "cancel") => Promise<void>;
  closeSaved: () => void;
  /** Lock or unlock the focused group. */
  toggleLock: () => void;
  pin: (key: FileKey) => void;
  unpin: (key: FileKey) => void;
  /** A preview tab becomes a normal one. */
  keepOpen: (key: FileKey) => void;
  reopenClosed: () => Promise<void>;
  /** Show Opened Editors (for the focused group). */
  openedList: boolean;
  setOpenedList: (open: boolean) => void;
  /** Compare with... (the open file against another file, or itself at a commit). */
  compareOpen: boolean;
  setCompareOpen: (open: boolean) => void;
}

const LAYOUT = (repoId: string) => `cv-layout:${repoId}`;
const ws = useWorkspace.getState;
const live = (repoId: string | null): TabSet => {
  const { tabs, activeTab, preview, pinned } = ws();
  const inRepo = (k: FileKey) => splitKey(k).repoId === repoId;
  return { tabs: tabs.filter(inRepo), active: activeTab && inRepo(activeTab) ? activeTab : null, preview: preview && inRepo(preview) ? preview : null, pinned: pinned.filter(inRepo) };
};
/** The groups with the focused one's live tabs in. */
const current = (groups: Group[], focused: number, repoId: string | null) => groups.map((g, i) => (i === focused ? { ...g, ...live(repoId) } : g));
/** Put a group in the workspace's tabs (other repositories' tabs stay as they are). */
const load = (repoId: string | null, g: TabSet) =>
  useWorkspace.setState((s) => ({ tabs: [...s.tabs.filter((k) => splitKey(k).repoId !== repoId), ...g.tabs], activeTab: g.active, preview: g.preview, pinned: g.pinned }));
const isDirty = (key: FileKey) => {
  const b = ws().buffers[key];
  return !!b && b.content !== b.saved;
};
const editors = (n: number) => `${n} ${n === 1 ? "editor" : "editors"}`;

const memory = new Map<string, { groups: Group[]; focused: number }>();
/** Repositories whose remembered layout was read this session: only their layout is saved (never an empty one first). */
const ready = new Set<string>();

/** Close, and for Close All and its kin say so with an Undo that brings back the tabs in their order and the active one. */
function finishClose(keys: FileKey[], kind: CloseKind) {
  const { focused, groups, repoId, closeEditors, announce } = useEditorGroups.getState();
  const old = { ...groups[focused], ...live(repoId) };
  const shut = keys.filter((k) => old.tabs.includes(k));
  if (!shut.length) return;
  closeEditors(shut);
  if (kind === "one") return announce(`Closed ${splitKey(shut[0]).path.split("/").pop()}`);
  const emptied = shut.length === old.tabs.length && groups.length > 1; // the group closes with its last tab
  toast(`Closed ${editors(shut.length)}`, { tone: "info", duration: 8000, action: { label: "Undo", onClick: () => undoClose(old, shut, focused, emptied) } });
}

function undoClose(old: Group, keys: FileKey[], index: number, emptied: boolean) {
  const state = useEditorGroups.getState();
  const { groups, focused, repoId } = state;
  const next = current(groups, focused, repoId);
  const closed = (old.closed ?? []).filter((c) => !keys.includes(c.key));
  // ponytail: by position, so a group added or closed since the close gets it beside where it was; a stable id if that matters.
  const fresh = emptied && next.length < MAX_GROUPS;
  const at = Math.min(index, next.length - (fresh ? 0 : 1));
  if (fresh) next.splice(at, 0, { ...old, closed });
  else next[at] = { ...next[at], ...restoreTabs(next[at], old), closed };
  load(repoId, next[at]);
  useEditorGroups.setState({ groups: next, focused: at });
  state.announce(`Reopened ${editors(keys.length)}`);
}

export const useEditorGroups = create<GroupsState>()((set, get) => ({
  repoId: null,
  groups: [{ ...EMPTY }],
  focused: 0,
  said: "",
  announce: (said) => set({ said }),
  pendingClose: null,
  openedList: false,
  setOpenedList: (openedList) => set({ openedList }),
  compareOpen: false,
  setCompareOpen: (compareOpen) => set({ compareOpen }),

  group: (i) => (i === get().focused ? { ...get().groups[i], ...live(get().repoId) } : (get().groups[i] ?? EMPTY)),
  groupOf: (key) => {
    const { focused, groups, group } = get();
    return group(focused).tabs.includes(key) ? focused : groups.findIndex((g, i) => i !== focused && g.tabs.includes(key));
  },
  renameKey: (from, to) => {
    const name = (k: FileKey) => (k === from ? to : k);
    set((s) => ({
      groups: s.groups.map((g) => ({
        ...g,
        tabs: g.tabs.map(name),
        active: g.active && name(g.active),
        preview: g.preview && name(g.preview),
        pinned: g.pinned.map(name),
        closed: g.closed?.map((c) => ({ ...c, key: name(c.key) })),
      })),
    }));
  },

  split: () => {
    const { groups, focused, repoId } = get();
    const cur = live(repoId);
    if (groups.length >= MAX_GROUPS || !cur.active) return;
    const next = current(groups, focused, repoId);
    next.splice(focused + 1, 0, { ...EMPTY, tabs: [cur.active], active: cur.active });
    load(repoId, next[focused + 1]);
    set({ groups: next, focused: focused + 1 });
  },

  focus: (i) => {
    const { groups, focused, repoId } = get();
    if (i === focused || !groups[i]) return;
    const next = current(groups, focused, repoId);
    load(repoId, next[i]);
    set({ groups: next, focused: i });
  },

  close: (i) => {
    const { groups, focused, repoId } = get();
    if (groups.length < 2 || !groups[i]) return;
    const next = current(groups, focused, repoId);
    const [gone] = next.splice(i, 1);
    const to = i === focused ? Math.min(i, next.length - 1) : focused > i ? focused - 1 : focused;
    next[to] = { ...next[to], closed: pushClosed(next[to].closed ?? [], gone.closed ?? []) }; // what it closed can still be reopened
    load(repoId, next[to]);
    set({ groups: next, focused: to });
  },

  moveTab: (key, from, to) => {
    const { groups, focused, repoId } = get();
    if (from === to || !groups[from] || !groups[to]) return;
    const next = current(groups, focused, repoId);
    const src = next[from];
    if (!src.tabs.includes(key)) return;
    next[from] = { ...src, ...closeTabs(src, [key]) };
    next[to] = { ...next[to], tabs: next[to].tabs.includes(key) ? next[to].tabs : [...next[to].tabs, key], active: key };
    // The emptied group closes; the file's new group gets the focus.
    const emptied = !next[from].tabs.length && next.length > 1;
    if (emptied) next.splice(from, 1);
    const target = emptied && from < to ? to - 1 : to;
    load(repoId, next[target]);
    set({ groups: next, focused: target });
  },

  switchRepo: (repoId) => {
    const { repoId: was, groups, focused } = get();
    if (repoId === was) return;
    if (was) memory.set(was, { groups: current(groups, focused, was), focused });
    const kept = repoId ? memory.get(repoId) : undefined;
    if (repoId && kept) {
      load(repoId, kept.groups[kept.focused]);
      set({ repoId, ...kept });
    } else {
      load(repoId, live(repoId)); // (the last repository's preview and pinned tabs are not this one's)
      set({ repoId, groups: [{ ...EMPTY, ...live(repoId) }], focused: 0 });
    }
  },

  restore: (repoId) => {
    ready.add(repoId);
    let saved: { groups: Group[]; focused: number } | null = null;
    try {
      saved = JSON.parse(localStorage.getItem(LAYOUT(repoId)) ?? "null");
    } catch {}
    const ok = (g: unknown): g is Group =>
      !!g && typeof g === "object" && Array.isArray((g as Group).tabs) && (g as Group).tabs.every((k) => typeof k === "string" && splitKey(k).repoId === repoId);
    if (!saved || !Array.isArray(saved.groups) || !saved.groups.length || saved.groups.length > MAX_GROUPS || !saved.groups.every(ok)) return false;
    const groups: Group[] = saved.groups
      .map((g) => ({ tabs: g.tabs, active: g.active && g.tabs.includes(g.active) ? g.active : (g.tabs[0] ?? null), ...parseMarks(g), locked: g.locked === true }))
      .filter((g) => g.tabs.length);
    if (!groups.length) return false;
    const focused = Math.min(Math.max(0, Number(saved.focused) || 0), groups.length - 1);
    load(repoId, groups[focused]);
    set({ repoId, groups, focused });
    return true;
  },

  closeEditors: (keys) => {
    const { groups, focused, repoId } = get();
    const next = current(groups, focused, repoId);
    const cur = next[focused];
    const shut = keys.filter((k) => cur.tabs.includes(k)).map((key) => ({ key, ...(lastCursor.get(key) ?? { line: 1, col: 1 }) }));
    next[focused] = { ...cur, ...closeTabs(cur, keys), closed: pushClosed(cur.closed ?? [], shut) };
    load(repoId, next[focused]);
    set({ groups: next });
  },

  requestClose: (keys, kind) => {
    const { focused, groups, group } = get();
    if (!keys.length) return;
    const elsewhere = groups.flatMap((g, i) => (i === focused ? [] : g.tabs));
    const unsaved = unsavedAmong(keys, isDirty, elsewhere);
    const pinned = kind === "all" ? keys.filter((k) => group(focused).pinned.includes(k)) : [];
    if (unsaved.length || pinned.length) set({ pendingClose: { keys, kind, unsaved, pinned } });
    else finishClose(keys, kind);
  },

  answerClose: async (answer) => {
    const asked = get().pendingClose;
    if (!asked) return;
    let keys = asked.keys;
    if (answer === "save") {
      const failed: FileKey[] = [];
      for (const k of asked.unsaved) if (isDirty(k) && !(await ws().saveBuffer(k))) failed.push(k); // (saveBuffer says why): those stay open, edits and all
      keys = keys.filter((k) => !failed.includes(k));
    } else if (answer === "discard") asked.unsaved.forEach((k) => ws().discardBuffer(k));
    set({ pendingClose: null });
    if (answer !== "cancel") finishClose(keys, asked.kind);
  },

  closeSaved: () => {
    const { group, focused, closeEditors } = get();
    const keys = savedTargets(group(focused), isDirty);
    if (keys.length) closeEditors(keys);
    toast(keys.length ? `Closed ${editors(keys.length)}` : "Nothing to close", { tone: "info" });
  },

  toggleLock: () => {
    const { groups, focused, announce } = get();
    const locked = !groups[focused].locked;
    set({ groups: groups.map((g, i) => (i === focused ? { ...g, locked } : g)) });
    announce(locked ? "Group locked: files you open go to another group" : "Group unlocked");
  },

  pin: (key) => {
    load(get().repoId, pinTab(live(get().repoId), key));
    get().announce(`Pinned ${splitKey(key).path.split("/").pop()}`);
  },
  unpin: (key) => {
    load(get().repoId, unpinTab(live(get().repoId), key));
    get().announce(`Unpinned ${splitKey(key).path.split("/").pop()}`);
  },
  keepOpen: (key) => {
    if (ws().preview === key) useWorkspace.setState({ preview: null });
    get().announce(`Kept ${splitKey(key).path.split("/").pop()} open`);
  },

  reopenClosed: async () => {
    const { groups, focused, repoId, group, announce } = get();
    const cur = group(focused);
    const list = [...(cur.closed ?? [])];
    const { tree, buffers } = ws();
    const usable = (c: ClosedEditor) => !cur.tabs.includes(c.key) && (!tree.length || tree.some((f) => f.path === splitKey(c.key).path) || !!buffers[c.key]);
    let last = list.pop();
    while (last && !usable(last)) last = list.pop();
    const next = current(groups, focused, repoId);
    next[focused] = { ...next[focused], closed: list };
    set({ groups: next });
    if (!last) return void toast("No closed editor to reopen", { tone: "info" });
    const { key, line, col } = last;
    load(repoId, { ...cur, tabs: [...cur.tabs, key], active: key });
    await ws().loadBuffer(key);
    useWorkspace.setState({ revealLine: { key, line, col, nonce: Date.now() } });
    announce(`Reopened ${splitKey(key).path.split("/").pop()}`);
  },
}));

/** A file opened from outside a locked group goes to another one (added to the right if needed). False: every group is locked. */
function routeOpen(key: FileKey) {
  const { groups, focused, repoId, group, focus } = useEditorGroups.getState();
  if (!groups[focused].locked || splitKey(key).repoId !== repoId || group(focused).tabs.includes(key)) return true;
  const to = lockedTarget(groups.map((g) => !!g.locked), focused, MAX_GROUPS);
  if (to === null) {
    toast("All editor groups are locked", { tone: "info", description: "Unlock one to open this file." });
    return false;
  }
  if (to === "new") {
    const next = current(groups, focused, repoId);
    next.splice(focused + 1, 0, { ...EMPTY });
    load(repoId, EMPTY);
    useEditorGroups.setState({ groups: next, focused: focused + 1 });
  } else focus(to);
  return true;
}

// Remember the layout of the shown repository whenever it changes.
function save() {
  const { repoId, groups, focused } = useEditorGroups.getState();
  if (!repoId || !ready.has(repoId)) return;
  const now = current(groups, focused, repoId).map((g) => ({ ...g, closed: undefined }));
  try {
    localStorage.setItem(LAYOUT(repoId), JSON.stringify({ groups: now, focused }));
  } catch {}
}
if (typeof window !== "undefined") {
  useWorkspace.setState({ restoreLayout: (repoId) => useEditorGroups.getState().restore(repoId), routeOpen });
  useEditorGroups.subscribe(save);
  useWorkspace.subscribe((s, prev) => {
    if (s.tabs !== prev.tabs || s.activeTab !== prev.activeTab || s.preview !== prev.preview || s.pinned !== prev.pinned) save();
  });
  useApp.subscribe((s, prev) => {
    if (s.activeRepoId !== prev.activeRepoId) useEditorGroups.getState().switchRepo(s.activeRepoId);
  });
  // Preview editors turned off: every preview tab becomes a normal one.
  useSettings.subscribe((s, prev) => {
    if (s["workbench.editor.enablePreview"] || !prev["workbench.editor.enablePreview"]) return;
    useWorkspace.setState({ preview: null });
    useEditorGroups.setState((g) => ({ groups: g.groups.map((x) => ({ ...x, preview: null })) }));
  });
}
