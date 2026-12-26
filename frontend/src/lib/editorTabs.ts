// The rules of one editor group's tabs: preview tabs, pinned tabs, what each Close command closes, where a file opened from
// outside a locked group goes, and what Undo and Reopen bring back. Pure, so scripts/check.mts runs it.

export interface TabSet {
  tabs: string[];
  active: string | null;
  /** The one tab the next preview open replaces. */
  preview: string | null;
  /** Always the first tabs, in order. */
  pinned: string[];
}

export interface ClosedEditor {
  key: string;
  line: number;
  col: number;
}

export const CLOSED_CAP = 10;

type IsDirty = (key: string) => boolean;

/** Show a file. A preview open reuses the preview tab (unless it has unsaved edits); any other open of a preview tab keeps it. */
export function openTab(g: TabSet, key: string, wantPreview: boolean, dirty: IsDirty): TabSet {
  const preview = wantPreview && !dirty(key);
  if (g.tabs.includes(key)) return { ...g, active: key, preview: g.preview === key && !wantPreview ? null : g.preview };
  if (!preview) return { ...g, tabs: [...g.tabs, key], active: key };
  if (g.preview && g.tabs.includes(g.preview) && !dirty(g.preview)) return { ...g, tabs: g.tabs.map((k) => (k === g.preview ? key : k)), active: key, preview: key };
  return { ...g, tabs: [...g.tabs, key], active: key, preview: key };
}

/** Close these tabs. A closed active tab hands over to its right-hand neighbour, or the nearest one left. */
export function closeTabs(g: TabSet, keys: readonly string[]): TabSet {
  const gone = new Set(keys);
  const tabs = g.tabs.filter((k) => !gone.has(k));
  let active = g.active;
  if (active && gone.has(active)) {
    const at = g.tabs.indexOf(active);
    active = g.tabs.slice(at).find((k) => !gone.has(k)) ?? g.tabs.slice(0, at).findLast((k) => !gone.has(k)) ?? null;
  }
  return { tabs, active, preview: g.preview && gone.has(g.preview) ? null : g.preview, pinned: g.pinned.filter((k) => !gone.has(k)) };
}

/** Pinned tabs sit at the left; pinning also keeps a preview tab. */
export function pinTab(g: TabSet, key: string): TabSet {
  if (!g.tabs.includes(key) || g.pinned.includes(key)) return g;
  const pinned = [...g.pinned, key];
  return { ...g, pinned, tabs: [...pinned, ...g.tabs.filter((k) => !pinned.includes(k))], preview: g.preview === key ? null : g.preview };
}

export function unpinTab(g: TabSet, key: string): TabSet {
  const pinned = g.pinned.filter((k) => k !== key);
  return { ...g, pinned, tabs: [...pinned, key, ...g.tabs.filter((k) => k !== key && !pinned.includes(k))] };
}

/** Close Saved: no unsaved edits and not pinned. */
export const savedTargets = (g: TabSet, dirty: IsDirty) => g.tabs.filter((k) => !dirty(k) && !g.pinned.includes(k));
/** Close Others keeps the tab it was asked on and every pinned tab. */
export const otherTargets = (g: TabSet, key: string) => g.tabs.filter((k) => k !== key && !g.pinned.includes(k));
/** Close to the Right keeps every pinned tab. */
export const rightTargets = (g: TabSet, key: string) => g.tabs.slice(g.tabs.indexOf(key) + 1).filter((k) => !g.pinned.includes(k));

/** The closing tabs whose unsaved edits only this group shows: a file still open in another group is not at risk. */
export const unsavedAmong = (keys: readonly string[], dirty: IsDirty, elsewhere: readonly string[]) => keys.filter((k) => dirty(k) && !elsewhere.includes(k));

/** Where a file opened from outside goes when `locks[focused]` is on: the next unlocked group to the right, else to the left,
 * else "new" (a group is added to the right), else null (every group is locked and there is no room for another). */
export function lockedTarget(locks: readonly boolean[], focused: number, maxGroups: number): number | "new" | null {
  for (let i = focused + 1; i < locks.length; i++) if (!locks[i]) return i;
  for (let i = focused - 1; i >= 0; i--) if (!locks[i]) return i;
  return locks.length < maxGroups ? "new" : null;
}

export const pushClosed = (list: readonly ClosedEditor[], closed: readonly ClosedEditor[]) =>
  [...list.filter((c) => !closed.some((n) => n.key === c.key)), ...closed].slice(-CLOSED_CAP);

/** Undo a close: the tabs in their old order and the old active tab; anything opened since stays, after them. */
export function restoreTabs(now: TabSet, old: TabSet): TabSet {
  const extra = now.tabs.filter((k) => !old.tabs.includes(k));
  return { tabs: [...old.tabs, ...extra], active: old.active, preview: old.preview, pinned: old.pinned };
}

/** A remembered group's tabs and marks, or null when they aren't (localStorage is user-editable). */
export function parseMarks(saved: { tabs: string[]; preview?: unknown; pinned?: unknown }): Pick<TabSet, "preview" | "pinned"> {
  const preview = typeof saved.preview === "string" && saved.tabs.includes(saved.preview) ? saved.preview : null;
  const pinned = Array.isArray(saved.pinned) ? saved.pinned.filter((k): k is string => typeof k === "string" && saved.tabs.includes(k)) : [];
  return { preview, pinned };
}
