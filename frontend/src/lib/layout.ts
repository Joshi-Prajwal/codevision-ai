import { useSyncExternalStore } from "react";

// The workspace layout a person chose, remembered in this browser. Someone who never changed it gets the calm default:
// explorer, editor and findings visible; the outline and queue collapsed; the bottom panel closed (each one click or its
// shortcut away). Only the person's own toggles are saved, and a saved choice always wins over the default.

export interface SavedLayout {
  bottom?: boolean;
  outline?: boolean;
  queue?: boolean;
}

const KEY = "cv-panels";

export const LAYOUT_DEFAULT: Required<Pick<SavedLayout, "bottom" | "outline" | "queue">> = { bottom: false, outline: false, queue: false };

export function readLayout(): SavedLayout {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

export function saveLayout(patch: SavedLayout) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...readLayout(), ...patch }));
  } catch {}
}

// Tells every section reading the saved layout that it changed (the outline and the queue each read it).
const listeners = new Set<() => void>();
const subscribe = (on: () => void) => {
  listeners.add(on);
  return () => listeners.delete(on);
};

/** A collapsible explorer section (the outline, the queue): collapsed until the person opens it, then as they left it. */
export function useSavedSection(name: "outline" | "queue"): [boolean, () => void] {
  const open = useSyncExternalStore(subscribe, () => readLayout()[name] ?? LAYOUT_DEFAULT[name], () => LAYOUT_DEFAULT[name]);
  const toggle = () => {
    saveLayout({ [name]: !open });
    listeners.forEach((on) => on());
  };
  return [open, toggle];
}
