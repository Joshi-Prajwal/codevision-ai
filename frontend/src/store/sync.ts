"use client";

// One way for the workbench to take in a new commit. Everything that can move it comes through syncToHead: a scan that finished, a head
// event from the server, the Refresh buttons, the window coming back, a mismatch the freshness bar notices. So none of them can differ.
//
// What it does, in order: (following) have the server move its clone to the branch head, with no scan; ask which commit the server shows;
// fetch what changed (the tree, the findings, and only the open files that changed); then apply all of it in one synchronous block: the
// commit chip, the status bar, the tree, the open files, the findings and the caches. Nothing on screen is ever a mix of the old commit
// and the new one. An answer that arrives after a newer sync started is dropped (the generation counter), and calling it twice for the
// same commit changes nothing.
//
// "following" moves with the branch head. "pinned" never moves by itself: a head event, a manual Refresh or a returning tab only learn
// where GitHub is, and the freshness bar offers "Go to latest". (Files a pinned tab opens later come from the server's copy, which a
// tab that follows may have moved on: see docs/known-limits.md.)

import { create, type StoreApi, type UseBoundStore } from "zustand";
import { sameSha, type SyncMode } from "@/lib/sync";
import * as api from "@/services/api";
import type { HeadEvent, SyncOutcome } from "@/lib/types";
import { syncHandlers, useApp } from "./app";
import { useBlame } from "./blame";
import { useEditorGroups } from "./editorGroups";
import { useNavigation } from "./navigation";
import { useSharedFreshness } from "./freshness";
import { useSourceControl } from "./sourceControl";
import { fileKey, splitKey, useWorkspace, type FileKey } from "./workspace";

/** Why a sync ran. A manual "refresh" always re-reads everything; the others stop when the commit on screen is already the one shown. */
export type SyncWhy = "scan" | "head" | "refresh" | "focus" | "mismatch" | "action";
export type Phase = "ok" | "offline" | "rate_limited" | "reconnect";

interface RepoSync {
  updating: boolean;
  mode: SyncMode;
  /** The commit the last sync moved to: the bar says "Updated to …" for a moment. */
  updatedTo: string | null;
  failed: string | null;
  /** Where GitHub's branch head is, as the server last said (7 characters). */
  remote: string | null;
  phase: Phase;
  retryAt: string | null;
  /** How long the last sync that moved the screen took, from its start to the new commit applied (the server's work included). */
  appliedMs: number | null;
}

const idle: RepoSync = { updating: false, mode: "following", updatedTo: null, failed: null, remote: null, phase: "ok", retryAt: null, appliedMs: null };

interface SyncState {
  byRepo: Record<string, RepoSync>;
  syncToHead: (repoId: string, why: SyncWhy) => Promise<void>;
  /** A `head` event (from the socket, or the answer to a check). `fromRequest`: the server also pushed it, so a tab that hears pushes lets that one act. */
  onHeadEvent: (e: HeadEvent, fromRequest?: boolean) => void;
  setMode: (repoId: string, mode: SyncMode) => void;
  clearUpdated: (repoId: string) => void;
  /** This tab shows `branch` of the repository: the server watches it while the tab is visible. */
  watch: (repoId: string, branch: string) => void;
  unwatch: () => void;
}

/** The newest sync per repository: an older one that finishes later must not apply. */
const latest: Record<string, number> = {};

const patchOf = (repoId: string, patch: Partial<RepoSync>): void =>
  useSync.setState((s: SyncState) => ({ byRepo: { ...s.byRepo, [repoId]: { ...(s.byRepo[repoId] ?? idle), ...patch } } }));

const isMissing = (e: unknown) => e instanceof Error && /not found|404|no longer exists/i.test(e.message);

/** What a server answer means for the screen. True: nothing moved, and the sync ends. */
function stopped(repoId: string, out: SyncOutcome): boolean {
  if (out.state === "synced" || out.state === "current") {
    patchOf(repoId, { phase: "ok", retryAt: null, remote: out.sha });
    return false;
  }
  if (out.state === "rate_limited") patchOf(repoId, { phase: "rate_limited", retryAt: out.retryAt ?? null });
  else if (out.state === "offline" || out.state === "reconnect") patchOf(repoId, { phase: out.state, retryAt: null });
  else if (out.state === "failed") patchOf(repoId, { failed: out.message ?? "The latest commit couldn't be read." });
  return true; // busy: a scan is running, and its end brings the screen to its commit
}

export const useSync: UseBoundStore<StoreApi<SyncState>> = create<SyncState>()((_set, get) => ({
  byRepo: {},
  setMode: (repoId, mode) => patchOf(repoId, { mode }),
  clearUpdated: (repoId) => patchOf(repoId, { updatedTo: null }),

  onHeadEvent: (e, fromRequest = false) => {
    const was = get().byRepo[e.repoId] ?? idle;
    patchOf(e.repoId, { remote: e.remote ?? was.remote, phase: e.state, retryAt: e.retryAt });
    if (e.state !== "ok" || was.mode !== "following" || (fromRequest && api.queueOpen())) return;
    const shown = useApp.getState().repos.find((r) => r.id === e.repoId)?.commit ?? null;
    if (e.changed || (e.remote && shown && !sameSha(e.remote, shown))) void get().syncToHead(e.repoId, "head");
    else if (e.displayed && shown && !sameSha(e.displayed, shown)) void get().syncToHead(e.repoId, "scan"); // another tab moved the server's copy
  },

  syncToHead: async (repoId, why) => {
    const generation = (latest[repoId] = (latest[repoId] ?? 0) + 1);
    const stale = () => latest[repoId] !== generation;
    const pinned = (get().byRepo[repoId] ?? idle).mode === "pinned";
    if (pinned && why !== "scan" && why !== "mismatch") {
      // The view stays where it is: only learn where GitHub is.
      try {
        get().onHeadEvent(await api.checkHead(repoId), true);
      } catch {
        patchOf(repoId, { phase: "offline" });
      }
      return;
    }
    const started = performance.now();
    patchOf(repoId, { updating: true, failed: null });
    try {
      const shownBefore = useApp.getState().repos.find((r) => r.id === repoId)?.commit ?? null;
      let moved: Extract<SyncOutcome, { state: "synced" }> | null = null;
      if (why !== "scan" && why !== "mismatch") {
        const out = await api.syncRepo(repoId); // the server reads the head and moves its clone to it when it is behind: no scan, no model
        if (stale()) return;
        if (stopped(repoId, out)) {
          patchOf(repoId, { updating: false });
          return;
        }
        if (out.state === "synced") moved = out;
        else if (out.state === "current" && why !== "refresh" && shownBefore && sameSha(shownBefore, out.sha)) {
          patchOf(repoId, { updating: false }); // the server had nothing to move, and the screen already shows its commit
          return;
        }
      }
      api.forgetRepoCaches(repoId);
      // Which open files to read again: all of them, unless GitHub's compare said exactly what changed.
      const said = moved?.changes && !moved.truncated ? moved.changes : null;
      const touched = said ? new Set(said.flatMap((c) => [c.path, c.from].filter((p): p is string => !!p))) : null;
      const renamed = Object.fromEntries((moved?.changes ?? []).filter((c) => c.status === "renamed" && c.from).map((c) => [c.from as string, c.path]));
      const keys = Object.keys(useWorkspace.getState().buffers).filter((k) => splitKey(k).repoId === repoId && (!touched || touched.has(splitKey(k).path)));
      // Everything at once: one round trip, not two (the server's copy is already where it is going).
      const [repos, tree, findings, scan, texts, fresh] = await Promise.all([
        api.listRepos(),
        api.getFileTree(repoId),
        api.listFindings(repoId),
        api.getScanContext(repoId).catch(() => null),
        // null: the head no longer has the file. undefined: it couldn't be read, so it is left as it is. A renamed file is read at its new path.
        Promise.all(keys.map((k) => api.getFile(repoId, renamed[splitKey(k).path] ?? splitKey(k).path).then((f) => f.content, (e: unknown) => (isMissing(e) ? null : undefined)))),
        api.getFreshness(repoId).catch(() => null),
      ]);
      if (stale()) return; // a newer sync is on its way and applies its own answer
      const sha = repos.find((r) => r.id === repoId)?.commit ?? null;
      if (why !== "refresh" && shownBefore && sameSha(shownBefore, sha)) {
        patchOf(repoId, { updating: false }); // already showing it
        return;
      }
      const incoming: Record<FileKey, string | null> = {};
      const follows: Record<FileKey, FileKey> = {};
      keys.forEach((k, i) => {
        if (texts[i] === undefined) return;
        incoming[k] = texts[i] as string | null;
        const to = renamed[splitKey(k).path];
        if (to && texts[i] !== null) follows[k] = fileKey(repoId, to);
      });
      // One synchronous block: React renders the new commit once.
      useApp.setState({ repos });
      const movedKeys = useWorkspace.getState().applyHead({ repoId, tree, findings, scan, incoming, renames: follows });
      for (const [from, to] of Object.entries(movedKeys)) {
        useEditorGroups.getState().renameKey(from, to); // the other editor groups follow too
        useNavigation.getState().rename(repoId, from, to);
      }
      useBlame.setState((s) => ({ byFile: Object.fromEntries(Object.entries(s.byFile).filter(([k]) => splitKey(k).repoId !== repoId)) }));
      // The freshness bar's answer changes in the same step, so it never shows GitHub's head or a "behind" banner from before the move.
      if (fresh && useSharedFreshness.getState().repoId === repoId) useSharedFreshness.setState({ data: fresh });
      // Source Control's copy of the changes is read again: its base may have moved (it says so, and keeps every edit).
      if (useSourceControl.getState().byRepo[repoId]) void useSourceControl.getState().load(repoId);
      const changed = Boolean(sha && !sameSha(shownBefore, sha));
      patchOf(repoId, { updating: false, updatedTo: changed ? sha : (get().byRepo[repoId]?.updatedTo ?? null), ...(changed && { appliedMs: Math.round(performance.now() - started) }) });
    } catch (e) {
      if (!stale()) patchOf(repoId, { updating: false, failed: e instanceof Error ? e.message : "The latest commit couldn't be read." });
    }
  },

  watch: (repoId, branch) => {
    watching = { repoId, branch };
    install();
    sendWatch();
  },
  unwatch: () => {
    watching = null;
    api.sendToQueue({ type: "unwatch" });
  },
}));

// ── Telling the server which branch this tab shows, and whether the tab is visible ──────────────────────────────────────────────────────

let watching: { repoId: string; branch: string } | null = null;
let installed = false;
const visible = () => typeof document === "undefined" || document.visibilityState === "visible";
const sendWatch = () => watching && api.sendToQueue({ type: "watch", ...watching, visible: visible() });

function install() {
  if (installed || typeof document === "undefined") return;
  installed = true;
  document.addEventListener("visibilitychange", () => {
    if (!watching) return;
    // A hidden tab stops counting: the server stops asking GitHub for it. A tab that comes back is checked once, at once: by the server when
    // the socket is open (it pushes what it finds), else by this tab.
    const sent = api.sendToQueue({ type: "visible", visible: visible() });
    if (visible() && !sent) void useSync.getState().syncToHead(watching.repoId, "focus");
  });
  api.onQueueOpen(sendWatch); // a reconnected socket is a new one: say again what this tab shows
}

syncHandlers.scanDone = (repoId) => void useSync.getState().syncToHead(repoId, "scan");
syncHandlers.head = (e) => useSync.getState().onHeadEvent(e);

// After a CodeVision action that can change GitHub (a pull request opened, undone, a change set approved, a commit from Source Control):
// the server checks the head now and again at 2, 4 and 8 seconds, then returns to its pace.
api.onGitHubWrite(() => {
  const repoId = useApp.getState().activeRepoId;
  if (repoId) void api.checkHead(repoId, true).then((e) => useSync.getState().onHeadEvent(e, true), () => undefined);
});
