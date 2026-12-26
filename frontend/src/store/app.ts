"use client";

import { create } from "zustand";
import * as api from "@/services/api";
import { defaults } from "@/lib/settings/registry";
import { useSettings, validSettings } from "@/store/settings";
import { advanceQueue, isActive } from "@/lib/queue";
import { errorInfo, type ApiErrorInfo } from "@/lib/errors";
import { LAYOUT_DEFAULT } from "@/lib/layout";
import type { HeadEvent } from "@/lib/types";
import type { AiStatus, AppNotification, AuthProvider, Engine, PrivacyMode, Repo, SandboxState, ScanJob, ScanOptions, User } from "@/lib/types";

export type PanelName = "sidebar" | "ai" | "bottom";
/** What the left sidebar shows. */
export type SidebarView = "explorer" | "search" | "scm" | "pulls";
export type BottomTab = "terminal" | "problems" | "review" | "security" | "agents";
export type Theme = "dark" | "light";
/** What the user picked; "system" follows the OS. */
export type ThemePref = Theme | "system";
/** What the command palette lists: everything, or one kind of result (Ctrl+P files, Ctrl+Shift+K findings, Ctrl+Shift+O
 * symbols in the open file, Ctrl+Alt+T symbols in the repository). */
export type PaletteMode = "all" | "files" | "findings" | "symbols" | "repo-symbols";

interface AppState {
  // auth stub
  user: User | null;
  authLoading: boolean;
  // repos & queue
  repos: Repo[];
  queue: ScanJob[];
  reposStatus: "idle" | "loading" | "ready" | "error";
  /** Why loading repositories failed (e.g. GitHub rejected the token). */
  reposError: ApiErrorInfo | null;
  activeRepoId: string | null;
  // shell
  panels: Record<PanelName, boolean>;
  /** Who last changed `panels`: `user` (a toggle, a shortcut, the activity rail, dragging a handle) or `app` (the app opening a panel, or
   *  the panel library reacting to its own layout). Only `user` changes are saved as the person's layout (lib/workbenchLayout.ts). */
  panelBy: "user" | "app";
  sidebarView: SidebarView;
  bottomTab: BottomTab;
  paletteOpen: boolean;
  paletteMode: PaletteMode;
  shortcutsOpen: boolean;
  notifications: AppNotification[];
  /** Set by the Fix review screen while a fix can be approved (palette + Ctrl+Enter). */
  approveTarget: { run: () => void; ref: string } | null;
  theme: Theme;
  themePref: ThemePref;

  loadSession: () => Promise<void>;
  signIn: (provider: AuthProvider) => Promise<User>;
  signOut: () => Promise<void>;
  loadRepos: () => Promise<void>;
  setActiveRepo: (repoId: string) => void;
  /** Queue a fresh scan of an already-added repo (e.g. after a failure). */
  /** The account's saved settings have arrived (live), so first-run decisions can be made. */
  settingsLoaded: boolean;
  /** The guided tour is showing (first run, or Help → Take the tour). */
  tourOpen: boolean;
  setTourOpen: (open: boolean) => void;
  /** The untrusted-code notice is open as a dialog (reached from the status bar's Sandbox item). */
  /** The assistant's availability as the status bar last read it (it polls; the top bar's trust chip shows the same). */
  aiStatus: AiStatus | null;
  /** Where scans run on this server, as the status bar last read it. null: not known, and then no sandbox is claimed. */
  sandbox: SandboxState | null;
  untrustedOpen: boolean;
  setUntrustedOpen: (open: boolean) => void;
  rescan: (repoId: string, full?: boolean, engines?: Engine[], mode?: { mode: PrivacyMode; cloudFallback: boolean }) => Promise<void>;
  /** Save a repository's privacy mode. */
  setRepoMode: (repoId: string, mode: PrivacyMode, cloudFallback: boolean) => Promise<void>;
  /** A scan waiting for the local model: Retry, or (Hybrid, for this scan only) Run in Cloud. */
  resumeJob: (jobId: string, cloud?: boolean) => Promise<void>;
  /** Register a repo (pasted or from GitHub) and queue a scan of `branch`. */
  addToQueue: (input: api.AddRepositoryInput, branch: string, options: ScanOptions) => Promise<{ repo: Repo; job: ScanJob }>;
  cancelJob: (jobId: string) => Promise<void>;
  /** Show a job the server started (Update to latest, or one Refresh started after a merge) in the queue, so its progress streams. */
  trackJob: (job: ScanJob) => void;
  /** Remove a repository from CodeVision (its clone, jobs and logs). */
  removeRepo: (repoId: string, fullName: string) => Promise<void>;
  tickQueue: () => void;
  /** Live mode: follow /ws/queue (reconnects by itself). Returns the unsubscribe. */
  watchQueue: () => () => void;


  togglePanel: (panel: PanelName) => void;
  /** Show this view in the sidebar (opening it); the view already showing closes the sidebar instead. */
  showSidebarView: (view: SidebarView) => void;
  /** Open the sidebar on this view (no toggling): for commands that also leave a non-IDE page. */
  setSidebarViewOpen: (view: SidebarView) => void;
  setPanel: (panel: PanelName, open: boolean, by?: "user" | "app") => void;
  setBottomTab: (tab: BottomTab) => void;
  setPaletteOpen: (open: boolean) => void;
  openPalette: (mode?: PaletteMode) => void;
  setShortcutsOpen: (open: boolean) => void;
  loadNotifications: () => Promise<void>;
  markNotificationRead: (id: string) => void;
  markAllNotificationsRead: () => void;
  pushNotification: (n: Omit<AppNotification, "id" | "createdAt" | "read">) => Promise<void>;
  setApproveTarget: (t: AppState["approveTarget"]) => void;
  setTheme: (pref: ThemePref) => void;
  /** Load the account's saved settings into this browser (live mode; on start and when the tab comes back into view). */
  syncSettings: () => Promise<void>;
}

/** Insert or replace a job by id, keeping queue order (oldest first). */
const upsertJob = (queue: ScanJob[], job: ScanJob) =>
  queue.some((j) => j.id === job.id) ? queue.map((j) => (j.id === job.id ? job : j)) : [...queue, job];

/** What a finished scan and a head event do is store/sync.ts's: it imports this store, so it registers its handlers here instead. */
export const syncHandlers: { scanDone?: (repoId: string) => void; head?: (e: HeadEvent) => void } = {};

/** A scan just finished: the commit it shows is now what the workbench has to show, with no Refresh. */
const followFinished = (before: ScanJob[], job: ScanJob) => {
  if (job.status === "done" && before.find((j) => j.id === job.id)?.status !== "done") syncHandlers.scanDone?.(job.repoId);
};

// Settings → Workbench → Reopen the last repository: the repository open last time, remembered in this browser.
const LAST_REPO = "cv-last-repo";
function rememberRepo(repoId: string) {
  try {
    localStorage.setItem(LAST_REPO, repoId);
  } catch {}
}
function lastRepo(repos: Repo[]): string | null {
  if (!useSettings.getState()["workbench.reopenLastRepository"]) return null;
  try {
    const id = localStorage.getItem(LAST_REPO);
    return repos.some((r) => r.id === id) ? id : null;
  } catch {
    return null;
  }
}

export const useApp = create<AppState>()((set, get) => ({
  user: null,
  authLoading: true,
  repos: [],
  queue: [],
  reposStatus: "idle",
  reposError: null,
  activeRepoId: null,
  panelBy: "app",
  panels: { sidebar: true, ai: true, bottom: LAYOUT_DEFAULT.bottom }, // a saved layout is applied on mount (AppShell)
  sidebarView: "explorer",
  bottomTab: "problems",
  paletteOpen: false,
  paletteMode: "all",
  shortcutsOpen: false,
  notifications: [],
  approveTarget: null,
  theme: "dark",
  themePref: "system",

  loadSession: async () => {
    const user = await api.getSession();
    set({ user, authLoading: false, settingsLoaded: !LIVE });
    if (user && LIVE) {
      await get().syncSettings();
      set({ settingsLoaded: true });
    }
  },
  syncSettings: async () => {
    // The account's saved settings (any device) replace this browser's copy; a key the account never saved (or reset) is
    // the registry's default. The theme is kept when the account never saved one, since it already applied before paint.
    const saved = await api.loadSavedSettings().catch(() => null);
    if (!saved) return;
    const { "workbench.colorTheme": theme, ...rest } = { ...defaults(), ...validSettings(saved) };
    useSettings.getState().set(rest);
    if ("workbench.colorTheme" in validSettings(saved)) get().setTheme(theme);
  },
  settingsLoaded: false,
  tourOpen: false,
  setTourOpen: (open) => set({ tourOpen: open }),
  aiStatus: null,
  sandbox: null,
  untrustedOpen: false,
  setUntrustedOpen: (open) => set({ untrustedOpen: open }),
  signIn: async (provider) => {
    const user = await api.signIn(provider);
    set({ user });
    return user;
  },
  signOut: async () => {
    await api.signOut();
    set({ user: null });
  },

  loadRepos: async () => {
    set({ reposStatus: "loading", reposError: null });
    try {
      const [repos, queue] = await Promise.all([api.listRepos(), api.getQueue()]);
      set((s) => ({ repos, queue, reposStatus: "ready", activeRepoId: s.activeRepoId ?? lastRepo(repos) ?? repos[0]?.id ?? null }));
    } catch (e) {
      set({ reposStatus: "error", reposError: errorInfo(e) });
    }
  },
  setActiveRepo: (activeRepoId) => {
    rememberRepo(activeRepoId);
    set({ activeRepoId });
  },
  setRepoMode: async (repoId, mode, cloudFallback) => {
    const repo = await api.setRepoMode(repoId, mode, cloudFallback);
    set((s) => ({ repos: s.repos.map((r) => (r.id === repoId ? { ...r, ...repo } : r)) }));
  },
  resumeJob: async (jobId, cloud = false) => {
    const job = await api.resumeScan(jobId, cloud);
    set((s) => ({ queue: upsertJob(s.queue, job) }));
  },
  rescan: async (repoId, full = false, engines, mode) => {
    const repo = get().repos.find((r) => r.id === repoId);
    if (!repo) return;
    if (mode) await get().setRepoMode(repoId, mode.mode, mode.cloudFallback);
    if (LIVE) {
      const job = await api.rescanRepo(repoId, full, engines);
      set((s) => ({ queue: upsertJob(s.queue, job) }));
      return;
    }
    const last = get().queue.findLast((j) => j.repoId === repoId);
    const job = await api.enqueueScan(repoId, last?.branch ?? repo.defaultBranch, {
      engines: engines ?? last?.engines ?? ["review", "security"],
      liveTargetPermission: last?.liveTargetPermission ?? false,
    });
    set((s) => ({ queue: [...s.queue, job] }));
  },
  addToQueue: async (input, branch, options) => {
    const { repo, job } = await api.addAndQueue(input, branch, options);
    set((s) => ({
      repos: s.repos.some((r) => r.id === repo.id) ? s.repos : [...s.repos, repo],
      queue: upsertJob(s.queue, job),
      activeRepoId: s.activeRepoId ?? repo.id,
    }));
    return { repo, job };
  },
  trackJob: (job) => {
    const before = get().queue;
    set((s) => ({ queue: upsertJob(s.queue, job) }));
    followFinished(before, job);
  },
  cancelJob: async (jobId) => {
    await api.cancelScan(jobId);
    const stop = (j: ScanJob) => j.id === jobId && (j.status === "queued" || j.status === "waiting_local" || isActive(j));
    set((s) => ({ queue: s.queue.map((j) => (stop(j) ? { ...j, status: "cancelled" } : j)) }));
  },
  removeRepo: async (repoId, fullName) => {
    await api.removeRepository(repoId, fullName);
    set((s) => {
      const repos = s.repos.filter((r) => r.id !== repoId);
      return { repos, queue: s.queue.filter((j) => j.repoId !== repoId), activeRepoId: s.activeRepoId === repoId ? (repos[0]?.id ?? null) : s.activeRepoId };
    });
  },
  // ponytail: mock timer drives the mock queue. Live mode never fakes progress: it follows /ws/queue.
  tickQueue: () => {
    const { queue } = get();
    if (LIVE) return;
    if (queue.some((j) => isActive(j) || j.status === "queued")) set({ queue: advanceQueue(queue, 1.2) });
  },
  watchQueue: () =>
    api.subscribeQueue((e) => {
      if (e.type === "snapshot") {
        set((s) => ({ repos: e.repos, queue: e.queue, reposStatus: "ready", reposError: null, activeRepoId: e.repos.some((r) => r.id === s.activeRepoId) ? s.activeRepoId : (lastRepo(e.repos) ?? e.repos[0]?.id ?? null) }));
      } else if (e.type === "head") {
        syncHandlers.head?.(e);
      } else if (e.type === "job") {
        const before = get().queue;
        set((s) => ({ queue: upsertJob(s.queue, e.job) }));
        followFinished(before, e.job);
        if (!get().repos.some((r) => r.id === e.job.repoId)) void api.listRepos().then((repos) => set({ repos }), () => {});
      } else {
        set((s) => {
          const repos = s.repos.filter((r) => r.id !== e.repoId);
          return { repos, queue: s.queue.filter((j) => j.repoId !== e.repoId), activeRepoId: s.activeRepoId === e.repoId ? (repos[0]?.id ?? null) : s.activeRepoId };
        });
      }
    }),

  togglePanel: (panel) =>
    set((s) => {
      return { panels: { ...s.panels, [panel]: !s.panels[panel] }, panelBy: "user" };
    }),
  showSidebarView: (view) =>
    set((s) => (s.panels.sidebar && s.sidebarView === view ? { panels: { ...s.panels, sidebar: false }, panelBy: "user" } : { sidebarView: view, panels: { ...s.panels, sidebar: true }, panelBy: "user" })),
  setSidebarViewOpen: (view) => set((s) => ({ sidebarView: view, panels: { ...s.panels, sidebar: true } })),
  setPanel: (panel, open, by = "app") => set((s) => (s.panels[panel] === open ? s : { panels: { ...s.panels, [panel]: open }, panelBy: by })),
  setBottomTab: (bottomTab) => set((s) => ({ bottomTab, panels: { ...s.panels, bottom: true } })),
  setPaletteOpen: (paletteOpen) => set(paletteOpen ? { paletteOpen } : { paletteOpen, paletteMode: "all" }),
  openPalette: (paletteMode = "all") => set({ paletteOpen: true, paletteMode, shortcutsOpen: false }),
  setShortcutsOpen: (shortcutsOpen) => set(shortcutsOpen ? { shortcutsOpen, paletteOpen: false } : { shortcutsOpen }),
  loadNotifications: async () => set({ notifications: await api.listNotifications() }),
  markNotificationRead: (id) => {
    set((s) => ({ notifications: s.notifications.map((n) => (n.id === id ? { ...n, read: true } : n)) }));
    void api.markNotificationRead(id);
  },
  markAllNotificationsRead: () => {
    set((s) => ({ notifications: s.notifications.map((n) => ({ ...n, read: true })) }));
    void api.markAllNotificationsRead();
  },
  pushNotification: async (n) => {
    const created = await api.addNotification(n);
    set((s) => ({ notifications: [created, ...s.notifications] }));
  },
  setApproveTarget: (approveTarget) => set({ approveTarget }),
  setTheme: (pref) => {
    const theme: Theme = pref === "system" ? (window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark") : pref;
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("cv-theme", pref);
    } catch {}
    set({ theme, themePref: pref });
    if (useSettings.getState()["workbench.colorTheme"] !== pref) useSettings.getState().set({ "workbench.colorTheme": pref });
  },
}));
