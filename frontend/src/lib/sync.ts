// The rules of keeping the workbench in step with GitHub, with no state and no network, so scripts/check.mts can test every branch.
// store/sync.ts does the fetching and applies what these decide.

import type { Freshness } from "./types";

/** "following": the view moves with the branch head. "pinned": a commit the person chose; it never moves by itself. */
export type SyncMode = "following" | "pinned";

/** Two commit ids are the same commit when one is the other's prefix (the app shows 7 characters, GitHub gives 40). */
export const sameSha = (a?: string | null, b?: string | null): boolean => !!a && !!b && (a.startsWith(b) || b.startsWith(a));

/** What a new head does to one open file. Unsaved edits are never overwritten. */
export type BufferVerdict =
  | { kind: "same" }
  | { kind: "update"; content: string } // clean: takes the new text where it stands (the editor applies it as an edit)
  | { kind: "changed-on-github"; content: string } // has unsaved edits: they stay, and the person chooses
  | { kind: "deleted-clean" } // clean and gone from the head: its tab closes, with a notice
  | { kind: "deleted-dirty" }; // has unsaved edits and is gone from the head: it stays, with a notice

/** `incoming`: the file as the head has it, null when the head no longer has it. */
export function bufferVerdict(buffer: { content: string; saved: string }, incoming: string | null): BufferVerdict {
  const dirty = buffer.content !== buffer.saved;
  if (incoming === null) return dirty ? { kind: "deleted-dirty" } : { kind: "deleted-clean" };
  if (incoming === buffer.saved) return { kind: "same" };
  return dirty ? { kind: "changed-on-github", content: incoming } : { kind: "update", content: incoming };
}

/** Keep the old array when nothing in the tree changed, so nothing that reads it renders again. */
export function mergeTree<T extends { path: string; language: string }>(old: T[], next: T[]): T[] {
  return old.length === next.length && old.every((f, i) => f.path === next[i].path && f.language === next[i].language) ? old : next;
}

export type FreshnessKind = "current" | "updating" | "behind" | "offline" | "rate-limited" | "reconnect" | "unknown";

/**
 * What the freshness bar says, from what the screen shows (`displayed`) against GitHub (`remote`). "Up to date" is only ever
 * said when they are the same commit; everything else is said as it is.
 */
export function freshnessWord(i: {
  mode: SyncMode;
  displayed: string | null;
  remote: string | null;
  updating: boolean;
  state: Freshness["state"] | null;
  /** The reset time, already in the viewer's clock ("14:05"). */
  retryAt?: string;
}): { kind: FreshnessKind; text: string } {
  if (i.state === "rate_limited") return { kind: "rate-limited", text: i.retryAt ? `Rate limited, retrying at ${i.retryAt}` : "Rate limited, retrying later" };
  if (i.state === "reconnect") return { kind: "reconnect", text: "GitHub needs reconnecting" };
  if (i.state === "unavailable") return { kind: "offline", text: "Offline" };
  if (i.updating) return { kind: "updating", text: "Updating…" };
  if (!i.remote || !i.displayed || i.state === null) return { kind: "unknown", text: "Checking…" };
  if (sameSha(i.displayed, i.remote)) return { kind: "current", text: i.mode === "following" ? "Following · up to date" : "Pinned · at the latest commit" };
  return { kind: "behind", text: "Behind GitHub" };
}
