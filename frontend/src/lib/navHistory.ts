// Go Back and Go Forward: where you have been in a repository, as a list and a place in it. Pure, so scripts/check.mts runs it.

export const NAV_CAP = 50;
/** A jump this close to where you are moves the current entry instead of adding one. */
export const NAV_NEAR = 10;

export interface NavLocation {
  key: string;
  line: number;
  col: number;
}

export interface NavState {
  entries: NavLocation[];
  index: number;
  /** The current entry was made by opening its file, so the jump that opening was for (a finding's line) takes its place. */
  opened: boolean;
}

export const emptyNav = (): NavState => ({ entries: [], index: -1, opened: false });

/** open: a file was shown. jump: the app moved the cursor (a finding, a search result). user: the person moved it. */
export type NavReason = "open" | "jump" | "user";

export function recordNav(nav: NavState, loc: NavLocation, reason: NavReason): NavState {
  const here = nav.entries[nav.index];
  if (here?.key === loc.key) {
    if (reason === "open") return nav; // the same file again: its entry already says where you were in it
    if (Math.abs(here.line - loc.line) <= NAV_NEAR || (nav.opened && reason === "jump")) {
      const entries = [...nav.entries];
      entries[nav.index] = loc;
      return { ...nav, entries, opened: false };
    }
  }
  const entries = [...nav.entries.slice(0, nav.index + 1), loc].slice(-NAV_CAP);
  return { entries, index: entries.length - 1, opened: reason === "open" };
}

/** The entry `dir` steps back or forward, past files that no longer exist, or -1 when there is nowhere to go. */
export function stepNav(nav: NavState, dir: 1 | -1, exists: (key: string) => boolean): number {
  for (let i = nav.index + dir; i >= 0 && i < nav.entries.length; i += dir) if (exists(nav.entries[i].key)) return i;
  return -1;
}

export const renameNav = (nav: NavState, from: string, to: string): NavState => ({ ...nav, entries: nav.entries.map((e) => (e.key === from ? { ...e, key: to } : e)) });

/** A saved history, or an empty one when it isn't one (sessionStorage is user-editable). */
export function parseNav(saved: unknown): NavState {
  const n = saved as Partial<NavState> | null;
  const place = (e: NavLocation) => !!e && typeof e.key === "string" && Number.isInteger(e.line) && Number.isInteger(e.col);
  if (!n || !Array.isArray(n.entries) || !n.entries.every(place) || !Number.isInteger(n.index) || n.index! >= n.entries.length || n.index! < (n.entries.length ? 0 : -1)) return emptyNav();
  return { entries: n.entries.slice(-NAV_CAP), index: Math.min(n.index!, NAV_CAP - 1), opened: false };
}
