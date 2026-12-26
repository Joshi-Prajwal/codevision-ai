"use client";

import { create } from "zustand";
import * as api from "@/services/api";
import { useSettings } from "@/store/settings";
import { useApp } from "@/store/app";
import { useSourceControl } from "@/store/sourceControl";
import { toast } from "@/components/ui/Toast";
import { isUniqueAnchor, locateAnchor } from "@/lib/anchor";
import { closeTabs, openTab } from "@/lib/editorTabs";
import { bufferVerdict, mergeTree } from "@/lib/sync";
import type {
  ApproveResult,
  ChatContext,
  ChatMessage,
  DismissReason,
  Engine,
  Finding,
  FixStatus,
  FixSuggestion,
  FixValidationPlan,
  FixValidationStepState,
  RecheckOutcome,
  RepoFile,
  Severity,
} from "@/lib/types";

// Workspace (IDE) state: files, editor buffers, findings, selection, fixes, chat
// and fix validation. Everything the explorer, editor, AI panel, problems list and
// status bar show is read from here, so selecting a finding updates all of them.

export type FileKey = string; // `${repoId}:${path}`
export const fileKey = (repoId: string, path: string): FileKey => `${repoId}:${path}`;
export const splitKey = (key: FileKey) => {
  const i = key.indexOf(":");
  return { repoId: key.slice(0, i), path: key.slice(i + 1) };
};

export interface Buffer {
  repoId: string;
  path: string;
  language: string;
  content: string;
  saved: string;
}

export interface ValidationRunState {
  plan: FixValidationPlan;
  findingId: string;
  states: FixValidationStepState[];
  /** Index of the step currently running (or -1). */
  current: number;
  stepStartedAt: number;
  /** Wall-clock start of each step (0 until it starts) — for the security log. */
  stepTimes: number[];
  status: "running" | "passed" | "cancelled";
}

export type SeverityFilter = Severity | "all";
export type AiTab = "findings" | "chat";

const SEVERITY_ORDER: Severity[] = ["critical", "high", "medium", "low", "info"];

/** Where the cursor last was in each file seen this session (a closed editor reopens there). */
export const lastCursor = new Map<FileKey, { line: number; col: number }>();

/** Open findings in reading order: severity, then file, then line. */
export function sortFindings(findings: Finding[], buffers: Record<FileKey, Buffer>): Finding[] {
  const line = (f: Finding) => {
    const b = buffers[fileKey(f.repoId, f.filePath)];
    return b ? (locateAnchor(b.content, f.anchor)?.startLine ?? 0) : 0;
  };
  return [...findings].sort(
    (a, b) =>
      SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) ||
      a.filePath.localeCompare(b.filePath) ||
      line(a) - line(b),
  );
}

interface WorkspaceState {
  repoId: string | null;
  tree: Pick<RepoFile, "path" | "language">[];
  findings: Finding[];
  status: "idle" | "loading" | "ready" | "error" | "unscanned"; // unscanned: the server says the repository was never scanned, so its files were never fetched
  /** Display threshold the findings were loaded with. */
  threshold: Severity;
  /** Live: the scan whose results `findings` came from (null: none had finished), so a newer one reloads them. */
  resultsJob: string | null;
  /** Findings left out because they are below the display threshold (Settings → Analysis). */
  hiddenBelowThreshold: number;
  tabs: FileKey[];
  activeTab: FileKey | null;
  /** The focused group's preview tab (the next preview open replaces it). */
  preview: FileKey | null;
  /** The focused group's pinned tabs. */
  pinned: FileKey[];
  buffers: Record<FileKey, Buffer>;
  /** Files the head changed (or removed) while they had unsaved edits: the edits stay, and the person chooses. content null: removed. */
  external: Record<FileKey, { content: string | null }>;
  selectedFindingId: string | null;
  /** Bumped to ask the editor to reveal + pulse the selected finding. */
  revealNonce: number;
  fixStatus: Record<string, FixStatus>;
  /** Lines just changed by an approved fix (editor flashes them). */
  flash: { key: FileKey; startLine: number; endLine: number; nonce: number } | null;
  cursor: { line: number; col: number } | null;
  /** Current editor selection (null when collapsed) — for "Ask AI about selection". */
  selection: { startLine: number; endLine: number; text: string } | null;
  /** Ask the editor to jump to a line (search-in-files results). */
  revealLine: { key: FileKey; line: number; col?: number; /** false: focus stays where it is (a toolbar button). */ focus?: boolean; nonce: number } | null;
  /** Bumped by Search in files (Ctrl+Shift+F): the Search view focuses its query. */
  searchFocus: number;
  /** Text for the chat or the assistant's message box (the editor's context menu: Ask CodeVision, Fix selection); never sent by itself. */
  composerPrefill: { target: "chat" | "assistant"; text: string; nonce: number } | null;
  /** Set by the editor groups store: restores a repository's remembered layout the first time it is shown (true when it did). */
  restoreLayout: ((repoId: string) => boolean) | null;
  /** Set by the editor groups store: a file opened from outside moves on from a locked group (false: there is nowhere for it to go). */
  routeOpen: ((key: FileKey) => boolean) | null;
  /** Reveal in Explorer: the sidebar's tree opens down to this file and focuses it. */
  revealInExplorer: { path: string; nonce: number } | null;
  /** A finding whose quick-info card the editor should open and focus once its file is showing (F8 from the keyboard). */
  cardFor: string | null;
  aiTab: AiTab;
  severityFilter: SeverityFilter;
  /** AI panel: show one engine's findings, or all. */
  engineFilter: Engine | "all";
  /** Live: how each engine went on the scan the findings come from. */
  scan: api.ScanContext | null;
  chat: Record<string, ChatMessage[]>;
  chatPending: boolean;
  chatHidden: { file: boolean; finding: boolean };
  validation: ValidationRunState | null;
  validationOpen: boolean;
  tick: number;

  /** `force`: reload even if this repo is already shown (e.g. a newer review finished). */
  loadRepo: (repoId: string, force?: boolean) => Promise<void>;
  /** A new commit is shown (store/sync.ts): the tree, the findings and the open files take it in one step, with no loading state. */
  applyHead: (next: { repoId: string; tree: Pick<RepoFile, "path" | "language">[]; findings: Finding[]; scan: api.ScanContext | null; incoming: Record<FileKey, string | null>; renames?: Record<FileKey, FileKey> }) => Record<FileKey, FileKey>;
  /** "Keep mine": the head's text becomes the base, so the person's version is the edit. */
  keepMine: (key: FileKey) => void;
  /** "Reload": the head's text replaces the file (and a file the head removed closes). */
  takeTheirs: (key: FileKey) => void;
  /** `preview`: in the preview tab, when that setting is on. */
  openFile: (repoId: string, path: string, options?: { preview?: boolean }) => Promise<void>;
  /** Load a file's buffer without touching the tabs (an editor group showing a file not loaded yet). */
  loadBuffer: (key: FileKey) => Promise<void>;
  setActiveTab: (key: FileKey) => void;
  closeTab: (key: FileKey) => void;
  editBuffer: (key: FileKey, content: string) => void;
  saveBuffer: (key: FileKey) => Promise<boolean>;
  /** Don't Save: the unsaved edits go, and a version the head brought while they were kept takes their place. */
  discardBuffer: (key: FileKey) => void;
  /** Re-read a file the source control view changed (discard, commit, change set taken in); an open buffer takes the new text. */
  reloadBuffer: (repoId: string, path: string) => Promise<void>;
  /** The workspace now shows another branch of this repository: its tabs and buffers go, and its scan is loaded. */
  showBranch: (repoId: string) => Promise<void>;
  selectFinding: (id: string | null, reveal?: boolean) => Promise<void>;
  /** `card`: also open the next finding's quick-info card in the editor, focused (keyboard F8). */
  stepFinding: (dir: 1 | -1, card?: boolean) => Promise<void>;
  /** Show this finding's details in the Findings panel, clearing any filter that would hide it. */
  showFindingDetails: (id: string) => Promise<void>;
  setSeverityFilter: (f: SeverityFilter) => void;
  setEngineFilter: (f: Engine | "all") => void;
  dismissFinding: (id: string, reason?: DismissReason, note?: string) => Promise<void>;
  /** Re-check a finding against the default branch. Resolved only when the re-check says so; "unavailable" changes nothing. */
  recheckFinding: (id: string) => Promise<RecheckOutcome>;
  approveFix: (findingId: string) => Promise<{ path: string; resolved: number }>;
  /** Approve: live, opens a pull request; mock, applies the sample fix in the editor and shows a sample pull request. */
  openPullRequest: (findingId: string, shown?: FixSuggestion) => Promise<{ result: ApproveResult; path?: string }>;
  explainFinding: (findingId: string, regenerate?: boolean) => Promise<api.ExplainOutcome>;
  suggestFix: (findingId: string, regenerate?: boolean) => Promise<api.FixOutcome>;
  rejectFix: (findingId: string) => Promise<void>;
  reviewAgain: (findingId: string) => Promise<void>;
  setCursor: (line: number, col: number) => void;
  setAiTab: (tab: AiTab) => void;
  chatContext: () => ChatContext | null;
  hideChatChip: (chip: "file" | "finding") => void;
  showChatChips: () => void;
  sendChat: (text: string) => Promise<void>;
  explainInChat: (findingId: string) => Promise<void>;
  startValidation: (findingId: string) => Promise<void>;
  cancelValidation: () => void;
  setValidationOpen: (open: boolean) => void;
}

// Timers for the fix-validation player live outside React state.
let validationTimer: ReturnType<typeof setTimeout> | undefined;
let tickTimer: ReturnType<typeof setInterval> | undefined;
/** Each start/cancel bumps this; an older run that is still awaiting its plan must not start. */
let validationRun = 0;
const stopTimers = () => {
  clearTimeout(validationTimer);
  clearInterval(tickTimer);
};

export const useWorkspace = create<WorkspaceState>()((set, get) => ({
  repoId: null,
  tree: [],
  findings: [],
  resultsJob: null,
  hiddenBelowThreshold: 0,
  status: "idle",
  threshold: "info",
  tabs: [],
  activeTab: null,
  preview: null,
  pinned: [],
  buffers: {},
  external: {},
  selectedFindingId: null,
  revealNonce: 0,
  fixStatus: {},
  flash: null,
  cursor: null,
  selection: null,
  revealLine: null,
  searchFocus: 0,
  composerPrefill: null,
  restoreLayout: null,
  routeOpen: null,
  revealInExplorer: null,
  cardFor: null,
  aiTab: "findings",
  severityFilter: "all",
  engineFilter: "all",
  scan: null,
  chat: {},
  chatPending: false,
  chatHidden: { file: false, finding: false },
  validation: null,
  validationOpen: false,
  tick: 0,

  loadRepo: async (repoId, force = false) => {
    // Settings → Analysis display threshold: the workspace hides findings below it.
    const threshold = useSettings.getState()["analysis.severityToShow"];
    // Live: the latest scan of this repository that has results. Findings loaded before it finished (the workspace was
    // opened mid-scan, then left and opened again) are stale, so they are loaded again.
    const resultsJob = LIVE ? (useApp.getState().queue.findLast((j) => j.repoId === repoId && api.hasResults(j))?.id ?? null) : null;
    if (!force && get().repoId === repoId && get().status === "ready" && get().threshold === threshold && get().resultsJob === resultsJob) return;
    set({ repoId, status: "loading", tree: [], findings: [], resultsJob, severityFilter: "all", engineFilter: "all", scan: null });
    try {
      const [tree, all, scan] = await Promise.all([api.getFileTree(repoId), api.listFindings(repoId), api.getScanContext(repoId).catch(() => null)]);
      if (get().repoId !== repoId) return;
      const findings = all.filter((f) => SEVERITY_ORDER.indexOf(f.severity) <= SEVERITY_ORDER.indexOf(threshold));
      const hiddenBelowThreshold = all.filter((f) => f.status === "open").length - findings.filter((f) => f.status === "open").length;
      set({ tree, findings, threshold, hiddenBelowThreshold, scan, status: "ready" });
      // Open something useful the first time a repo is shown: the file of its worst finding.
      const s = get();
      const hasTab = s.tabs.some((k) => splitKey(k).repoId === repoId);
      // Settings → Workbench → Open the findings panel on start: on, the AI panel opens when there are open findings
      // (on its Findings tab unless you picked another); off, it stays closed until you open it.
      if (!hasTab) {
        const autoOpen = useSettings.getState()["workbench.findings.autoOpen"];
        if (!autoOpen) useApp.getState().setPanel("ai", false);
        // (Findings is its first tab; below 1280 px the panel would cover the editor, so it stays as the workspace set it)
        // A secondary panel the person closed (the saved layout) stays closed.
        else if (useSettings.getState()["workbench.layout.secondaryVisible"] && findings.some((f) => f.status === "open") && !window.matchMedia("(max-width: 1279px)").matches) useApp.getState().setPanel("ai", true);
        // The layout this repository had last time (split editor groups and their files), else the worst finding's file.
        if (!get().restoreLayout?.(repoId)) {
          const worst = sortFindings(findings.filter((f) => f.status === "open"), s.buffers)[0];
          const path = worst?.filePath ?? tree.find((f) => /readme/i.test(f.path))?.path ?? tree[0]?.path;
          if (path) await get().openFile(repoId, path);
        }
      } else if (!s.activeTab || splitKey(s.activeTab).repoId !== repoId) {
        set({ activeTab: s.tabs.find((k) => splitKey(k).repoId === repoId) ?? null });
      }
      // Load files that have findings so every list can show exact line numbers.
      const withFindings = [...new Set(findings.filter((f) => f.status === "open").map((f) => f.filePath))];
      const missing = withFindings.filter((p) => !get().buffers[fileKey(repoId, p)]);
      const loaded = await Promise.all(missing.map((p) => api.getFile(repoId, p).catch(() => null)));
      set((st) => {
        const buffers = { ...st.buffers };
        for (const file of loaded) {
          const key = file && fileKey(repoId, file.path);
          if (file && key && !buffers[key]) buffers[key] = { repoId, path: file.path, language: file.language, content: file.content, saved: file.content };
        }
        return { buffers };
      });
      // A finding selected elsewhere (e.g. Scan Overview) is revealed once its file is open.
      const sel = get().selectedFindingId;
      if (sel && findings.some((f) => f.id === sel)) await get().selectFinding(sel, true);
    } catch (e) {
      // "It hasn't been scanned here yet" (409): nothing failed, there is just nothing to load. A repository still being cloned is [] (getFileTree).
      if (get().repoId === repoId) set({ status: e instanceof Error && /hasn't been scanned here yet/.test(e.message) ? "unscanned" : "error" });
    }
  },

  applyHead: ({ repoId, tree, findings: all, scan, incoming, renames = {} }) => {
    const s = get();
    if (s.repoId !== repoId) return {}; // another repository is shown: it loads itself when it is
    const open = (f: Finding) => f.status === "open";
    const findings = all.filter((f) => SEVERITY_ORDER.indexOf(f.severity) <= SEVERITY_ORDER.indexOf(s.threshold));
    const buffers = { ...s.buffers };
    const external = { ...s.external };
    const gone: FileKey[] = [];
    const moved: Record<FileKey, FileKey> = {};
    for (const [key, text] of Object.entries(incoming)) {
      const b = buffers[key];
      if (!b) continue;
      const to = renames[key];
      if (to && text !== null && b.content === b.saved) {
        // Renamed on GitHub and clean: the same tab, under its new name, with the new text.
        buffers[to] = { ...b, path: splitKey(to).path, content: text, saved: text };
        delete buffers[key];
        delete external[key];
        moved[key] = to;
        continue;
      }
      const v = bufferVerdict(b, to ? null : text); // a renamed file with unsaved edits: its old name is gone from the head
      if (v.kind === "update") {
        buffers[key] = { ...b, content: v.content, saved: v.content }; // the editor applies a changed value as an edit: cursor, scroll and undo stay
        delete external[key];
      } else if (v.kind === "changed-on-github") external[key] = { content: v.content };
      else if (v.kind === "deleted-dirty") external[key] = { content: null };
      else if (v.kind === "deleted-clean") {
        gone.push(key);
        delete buffers[key];
        delete external[key];
      } else delete external[key];
    }
    const tabs = s.tabs.filter((k) => !gone.includes(k)).map((k) => moved[k] ?? k);
    const preview = s.preview && gone.includes(s.preview) ? null : s.preview ? (moved[s.preview] ?? s.preview) : null;
    const pinned = s.pinned.filter((k) => !gone.includes(k)).map((k) => moved[k] ?? k);
    const activeTab = s.activeTab && gone.includes(s.activeTab) ? (tabs.filter((k) => splitKey(k).repoId === repoId)[0] ?? null) : s.activeTab ? (moved[s.activeTab] ?? s.activeTab) : null;
    set({
      tree: mergeTree(s.tree, tree),
      findings,
      hiddenBelowThreshold: all.filter(open).length - findings.filter(open).length,
      scan,
      resultsJob: LIVE ? (useApp.getState().queue.findLast((j) => j.repoId === repoId && api.hasResults(j))?.id ?? null) : s.resultsJob,
      buffers,
      external,
      tabs,
      activeTab,
      preview,
      pinned,
    });
    for (const key of gone) toast(`${splitKey(key).path} was deleted on GitHub`, { description: "Its tab was closed." });
    return moved;
  },

  keepMine: (key) =>
    set((s) => {
      const theirs = s.external[key]?.content;
      const external = Object.fromEntries(Object.entries(s.external).filter(([k]) => k !== key));
      return { external, buffers: s.buffers[key] && theirs != null ? { ...s.buffers, [key]: { ...s.buffers[key], saved: theirs } } : s.buffers };
    }),

  takeTheirs: (key) => {
    const theirs = get().external[key]?.content;
    set((s) => {
      const external = Object.fromEntries(Object.entries(s.external).filter(([k]) => k !== key));
      return { external, buffers: s.buffers[key] && theirs != null ? { ...s.buffers, [key]: { ...s.buffers[key], content: theirs, saved: theirs } } : s.buffers };
    });
    if (theirs == null) {
      get().closeTab(key);
      set((s) => ({ buffers: Object.fromEntries(Object.entries(s.buffers).filter(([k]) => k !== key)) }));
    }
  },

  openFile: async (repoId, path, options) => {
    const key = fileKey(repoId, path);
    if (get().routeOpen?.(key) !== false)
      set((s) => {
        const dirty = (k: FileKey) => !!s.buffers[k] && s.buffers[k].content !== s.buffers[k].saved;
        const g = openTab({ tabs: s.tabs, active: s.activeTab, preview: s.preview, pinned: s.pinned }, key, !!options?.preview && useSettings.getState()["workbench.editor.enablePreview"], dirty);
        return { tabs: g.tabs, activeTab: g.active, preview: g.preview };
      });
    if (get().buffers[key]) return;
    const file = await api.getFile(repoId, path);
    set((s) => ({
      buffers: s.buffers[key] ? s.buffers : { ...s.buffers, [key]: { repoId, path, language: file.language, content: file.content, saved: file.content } },
    }));
  },

  loadBuffer: async (key) => {
    if (get().buffers[key]) return;
    const { repoId, path } = splitKey(key);
    const file = await api.getFile(repoId, path).catch(() => null);
    if (!file) return;
    set((s) => ({
      buffers: s.buffers[key] ? s.buffers : { ...s.buffers, [key]: { repoId, path, language: file.language, content: file.content, saved: file.content } },
    }));
  },

  setActiveTab: (key) => set({ activeTab: key }),

  closeTab: (key) =>
    set((s) => {
      const i = s.tabs.indexOf(key);
      const tabs = s.tabs.filter((k) => k !== key);
      const sameRepo = tabs.filter((k) => splitKey(k).repoId === splitKey(key).repoId);
      const activeTab = s.activeTab === key ? (sameRepo[Math.min(i, sameRepo.length - 1)] ?? null) : s.activeTab;
      const { preview, pinned } = closeTabs({ tabs: s.tabs, active: s.activeTab, preview: s.preview, pinned: s.pinned }, [key]);
      // Closing a tab keeps unsaved edits in memory (like an IDE's hot exit).
      return { tabs, activeTab, preview, pinned };
    }),

  editBuffer: (key, content) =>
    set((s) => (s.buffers[key] && s.buffers[key].content !== content ? { buffers: { ...s.buffers, [key]: { ...s.buffers[key], content } }, preview: s.preview === key ? null : s.preview } : s)),

  saveBuffer: async (key) => {
    if (get().preview === key) set({ preview: null }); // saving keeps a preview tab, with or without changes
    const b = get().buffers[key];
    if (!b || b.content === b.saved) return false;
    try {
      useSourceControl.getState().set(await api.saveFile(b.repoId, b.path, b.content));
    } catch (e) {
      toast("Couldn't save", { tone: "error", description: e instanceof Error ? e.message : undefined });
      return false;
    }
    set((s) => ({ buffers: { ...s.buffers, [key]: { ...s.buffers[key], saved: b.content } } }));
    return true;
  },

  discardBuffer: (key) => {
    if (get().external[key]) return get().takeTheirs(key);
    set((s) => (s.buffers[key] ? { buffers: { ...s.buffers, [key]: { ...s.buffers[key], content: s.buffers[key].saved } } } : s));
  },

  showBranch: async (repoId) => {
    set((s) => {
      const tabs = s.tabs.filter((k) => splitKey(k).repoId !== repoId);
      const buffers = Object.fromEntries(Object.entries(s.buffers).filter(([, b]) => b.repoId !== repoId));
      const inRepo = (k: FileKey | null) => !!k && splitKey(k).repoId === repoId;
      return { tabs, buffers, activeTab: inRepo(s.activeTab) ? null : s.activeTab, preview: inRepo(s.preview) ? null : s.preview, pinned: s.pinned.filter((k) => !inRepo(k)), selectedFindingId: null };
    });
    await get().loadRepo(repoId, true);
  },

  reloadBuffer: async (repoId, path) => {
    const key = fileKey(repoId, path);
    if (!get().buffers[key]) return;
    const file = await api.getFile(repoId, path);
    set((s) => (s.buffers[key] ? { buffers: { ...s.buffers, [key]: { ...s.buffers[key], content: file.content, saved: file.content } } } : s));
  },

  selectFinding: async (id, reveal = true) => {
    if (!id) {
      set({ selectedFindingId: null });
      return;
    }
    const f = get().findings.find((x) => x.id === id);
    set((s) => ({ selectedFindingId: id, revealNonce: reveal ? s.revealNonce + 1 : s.revealNonce }));
    if (f) await get().openFile(f.repoId, f.filePath, { preview: true });
  },

  stepFinding: async (dir, card = false) => {
    const s = get();
    const list = sortFindings(
      s.findings.filter((f) => f.status === "open" && (s.severityFilter === "all" || f.severity === s.severityFilter) && (s.engineFilter === "all" || f.engine === s.engineFilter)),
      s.buffers,
    );
    if (list.length === 0) return;
    const i = list.findIndex((f) => f.id === s.selectedFindingId);
    const next = list[(i + dir + list.length) % list.length];
    set({ aiTab: "findings", cardFor: card ? next.id : null });
    await get().selectFinding(next.id, true);
  },

  showFindingDetails: async (id) => {
    const f = get().findings.find((x) => x.id === id);
    if (!f) return;
    set((s) => ({
      aiTab: "findings",
      cardFor: null,
      severityFilter: s.severityFilter === "all" || s.severityFilter === f.severity ? s.severityFilter : "all",
      engineFilter: s.engineFilter === "all" || s.engineFilter === f.engine ? s.engineFilter : "all",
    }));
    await get().selectFinding(id, true);
  },

  setSeverityFilter: (severityFilter) => set({ severityFilter }),
  setEngineFilter: (engineFilter) => set({ engineFilter }),

  dismissFinding: async (id, reason = "ignore", note) => {
    const done = await api.dismissFinding(id, reason, note);
    set((s) => ({
      findings: s.findings.map((f) => (f.id === id ? { ...f, status: reason === "fixed" ? "fixed" : "dismissed", ...(done.dismissal && { dismissal: done.dismissal }) } : f)),
      selectedFindingId: s.selectedFindingId === id ? null : s.selectedFindingId,
    }));
  },

  recheckFinding: async (id) => {
    const outcome = await api.recheckFinding(id);
    if (outcome.state !== "unavailable") {
      const { recheck, status, resolvedAt, afterMerge } = outcome.finding;
      set((s) => ({ findings: s.findings.map((f) => (f.id === id ? { ...f, recheck, status, resolvedAt, afterMerge } : f)), selectedFindingId: outcome.state === "resolved" && s.selectedFindingId === id ? null : s.selectedFindingId }));
    }
    return outcome;
  },

  // Rule 3: the only path that edits code for a finding — runs on an explicit Approve.
  approveFix: async (findingId) => {
    const f = get().findings.find((x) => x.id === findingId);
    if (!f?.fix || f.fix.status !== "proposed") throw new Error("This fix is no longer pending.");
    const fix = f.fix;
    await get().openFile(f.repoId, fix.filePath);
    const key = fileKey(f.repoId, fix.filePath);
    const buffer = get().buffers[key];
    if (!buffer || !isUniqueAnchor(buffer.content, fix.before)) {
      throw new Error("The file changed since this fix was proposed. Use Review again.");
    }
    const start = locateAnchor(buffer.content, fix.before)!.startLine;
    const next = buffer.content.replace(fix.before, () => fix.after);
    // Record a sandbox re-test only when a validation run of this fix actually passed.
    const v = get().validation;
    const retest = v?.findingId === findingId && v.status === "passed" ? { status: "passed" as const, sandboxId: v.plan.sandboxId } : undefined;
    const { resolved } = await api.approveFix(fix.id, next, retest);
    set((s) => ({
      buffers: { ...s.buffers, [key]: { ...s.buffers[key], content: next } },
      findings: s.findings.map((x) =>
        resolved.includes(x.id) ? { ...x, status: "fixed", fix: x.id === findingId && x.fix ? { ...x.fix, status: "approved" } : x.fix } : x,
      ),
      fixStatus: { ...s.fixStatus, [fix.id]: "approved" },
      activeTab: key,
      selectedFindingId: null,
      flash: { key, startLine: start, endLine: start + fix.after.split("\n").length - 1, nonce: Date.now() },
    }));
    return { path: fix.filePath, resolved: resolved.length };
  },

  // `shown`: the fix on the review screen, for a finding that isn't in the workspace's current list (a fix opened
  // from an older scan's finding): the server still checks that it can be approved.
  openPullRequest: async (findingId, shown) => {
    const f = get().findings.find((x) => x.id === findingId);
    const current = f?.fix ?? shown;
    if (!current || (current.status !== "proposed" && current.status !== "failed")) throw new Error("This fix is no longer pending.");
    const fixId = current.id;
    const patchFix = (patch: Partial<FixSuggestion>) =>
      set((s) => ({
        findings: s.findings.map((x) => (x.id === findingId && x.fix ? { ...x, fix: { ...x.fix, ...patch } } : x)),
        fixStatus: patch.status ? { ...s.fixStatus, [fixId]: patch.status } : s.fixStatus,
      }));
    if (LIVE) {
      const result = await api.openPullRequest(fixId);
      if (result.result === "pr_opened") patchFix({ status: "pr_opened", branch: result.branch, prNumber: result.prNumber, prUrl: result.prUrl });
      if (result.result === "file_changed") patchFix({ error: result.message });
      return { result };
    }
    // Mock: the sample fix is applied in the editor as before, and a sample pull request is shown. Nothing is created anywhere.
    const { path } = await get().approveFix(findingId);
    const result = await api.openPullRequest(fixId);
    if (result.result === "pr_opened") patchFix({ status: "pr_opened", branch: result.branch, prNumber: result.prNumber, sample: true });
    return { result, path };
  },

  explainFinding: async (findingId, regenerate = false) => {
    const outcome = await api.explainFinding(findingId, regenerate);
    if (outcome.state === "ready") {
      set((s) => ({ findings: s.findings.map((x) => (x.id === findingId ? { ...x, explanation: outcome.finding.explanation } : x)) }));
    }
    return outcome;
  },

  suggestFix: async (findingId, regenerate = false) => {
    const outcome = await api.suggestFix(findingId, regenerate);
    if (outcome.state === "ready" || outcome.state === "no_fix") {
      set((s) => ({
        findings: s.findings.map((x) => (x.id === findingId ? { ...x, fix: outcome.fix } : x)),
        fixStatus: { ...s.fixStatus, [outcome.fix.id]: outcome.fix.status },
      }));
    }
    return outcome;
  },

  rejectFix: async (findingId) => {
    const f = get().findings.find((x) => x.id === findingId);
    if (!f?.fix) return;
    const fix = await api.rejectFix(f.fix.id);
    set((s) => ({
      findings: s.findings.map((x) => (x.id === findingId ? { ...x, fix } : x)),
      fixStatus: { ...s.fixStatus, [fix.id]: fix.status },
    }));
  },

  reviewAgain: async (findingId) => {
    const fix = await api.reviewAgain(findingId);
    set((s) => ({
      findings: s.findings.map((x) => (x.id === findingId ? { ...x, fix } : x)),
      fixStatus: { ...s.fixStatus, [fix.id]: fix.status },
    }));
  },

  setCursor: (line, col) => set({ cursor: { line, col } }),

  setAiTab: (aiTab) => set({ aiTab }),

  chatContext: () => {
    const s = get();
    if (!s.repoId) return null;
    const active = s.activeTab ? splitKey(s.activeTab) : null;
    const finding = s.findings.find((f) => f.id === s.selectedFindingId);
    return {
      repoId: s.repoId,
      repoName: s.repoId,
      filePath: s.chatHidden.file ? undefined : (finding?.filePath ?? (active?.repoId === s.repoId ? active.path : undefined)),
      findingId: s.chatHidden.finding ? undefined : finding?.id,
      findingTitle: s.chatHidden.finding ? undefined : finding?.title,
      findingSeverity: s.chatHidden.finding ? undefined : finding?.severity,
    };
  },

  hideChatChip: (chip) => set((s) => ({ chatHidden: { ...s.chatHidden, [chip]: true } })),
  showChatChips: () => set({ chatHidden: { file: false, finding: false } }),

  sendChat: async (text) => {
    const ctx = get().chatContext();
    const trimmed = text.trim();
    if (!ctx || !trimmed || get().chatPending) return;
    const line = trimmed.match(/line\s+(\d+)/i)?.[1];
    const base = ctx.filePath?.slice(ctx.filePath.lastIndexOf("/") + 1);
    const user: ChatMessage = {
      id: `u_${Date.now()}`,
      role: "user",
      at: new Date().toISOString(),
      text: trimmed,
      ref: line && base ? `${base}:${line}` : undefined,
    };
    const repoId = ctx.repoId;
    const history = (get().chat[repoId] ?? []).slice(-6).map((m) => ({ role: m.role, text: m.text }));
    set((s) => ({ chat: { ...s.chat, [repoId]: [...(s.chat[repoId] ?? []), user] }, chatPending: true }));
    try {
      const reply = await api.sendChatMessage(ctx, trimmed, history);
      set((s) => ({ chat: { ...s.chat, [repoId]: [...(s.chat[repoId] ?? []), reply] } }));
    } finally {
      set({ chatPending: false });
    }
  },

  explainInChat: async (findingId) => {
    set({ aiTab: "chat", chatHidden: { file: false, finding: false } });
    await get().selectFinding(findingId, false);
    const f = get().findings.find((x) => x.id === findingId);
    await get().sendChat(f ? `Explain "${f.title}" and how to fix it` : "Explain this finding");
  },

  startValidation: async (findingId) => {
    const f = get().findings.find((x) => x.id === findingId);
    if (!f?.fix) return;
    stopTimers();
    const run = ++validationRun;
    const plan = await api.getValidationPlan(f.fix.id);
    if (run !== validationRun) return; // superseded by a newer start, or cancelled meanwhile
    set({
      validation: { plan, findingId, states: plan.steps.map(() => "waiting"), current: -1, stepStartedAt: Date.now(), stepTimes: plan.steps.map(() => 0), status: "running" },
      validationOpen: true,
    });
    tickTimer = setInterval(() => set({ tick: Date.now() }), 120);
    const runStep = (i: number) => {
      const v = get().validation;
      if (run !== validationRun || !v || v.status !== "running") return;
      if (i >= plan.steps.length) {
        clearInterval(tickTimer);
        set({ validation: { ...v, current: -1, status: "passed" } });
        return;
      }
      const now = Date.now();
      set({
        validation: {
          ...v,
          current: i,
          stepStartedAt: now,
          stepTimes: v.stepTimes.map((t, j) => (j === i ? now : t)),
          states: v.states.map((st, j) => (j === i ? "running" : st)),
        },
      });
      validationTimer = setTimeout(() => {
        const cur = get().validation;
        if (run !== validationRun || !cur || cur.status !== "running") return;
        set({ validation: { ...cur, states: cur.states.map((st, j) => (j === i ? "passed" : st)) } });
        runStep(i + 1);
      }, plan.steps[i].playMs);
    };
    validationTimer = setTimeout(() => runStep(0), 350);
  },

  cancelValidation: () => {
    validationRun++;
    stopTimers();
    const v = get().validation;
    if (!v || v.status !== "running") return;
    set({ validation: { ...v, current: -1, status: "cancelled", states: v.states.map((st) => (st === "passed" ? st : "cancelled")) } });
  },

  setValidationOpen: (validationOpen) => set({ validationOpen }),
}));
