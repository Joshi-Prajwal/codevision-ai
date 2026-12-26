"use client";

import { useEffect } from "react";
import { useSync } from "@/store/sync";
import { FolderGit2 } from "lucide-react";
import { EmptyState, ErrorState, toast } from "@/components/ui";
import * as api from "@/services/api";
import { useApp } from "@/store/app";
import { useSession } from "@/store/session";
import { useEditorGroups } from "@/store/editorGroups";
import { useNavigation } from "@/store/navigation";
import { useSettings } from "@/store/settings";
import { splitKey, useWorkspace } from "@/store/workspace";
import { EditorArea } from "./EditorArea";
import { NotScanned } from "@/components/states";
import { typing } from "@/components/shell/shortcuts";
import { chordOf, commandFor } from "@/lib/shortcuts";

/** Typing in a field other than the code editor (the editor's own keys are its, below). */
const inField = (el: EventTarget | null) => typing(el) && !(el as HTMLElement).closest(".monaco-editor");

export function Workspace() {
  const activeRepoId = useApp((s) => s.activeRepoId);
  const reposStatus = useApp((s) => s.reposStatus);
  const setPanel = useApp((s) => s.setPanel);
  const loadRepo = useWorkspace((s) => s.loadRepo);
  const status = useWorkspace((s) => s.status);

  const startSession = useSession((s) => s.start);

  const threshold = useSettings((s) => s["analysis.severityToShow"]);

  useEffect(() => {
    if (!activeRepoId) return;
    void loadRepo(activeRepoId);
    void startSession(activeRepoId);
  }, [activeRepoId, loadRepo, startSession, threshold]);

  // Live: opened before the worker cloned the repo (no files yet)? Load it once the clone's commit arrives.
  const cloned = useApp((s) => s.queue.findLast((j) => j.repoId === s.activeRepoId)?.commit ?? "");
  useEffect(() => {
    if (!LIVE || !activeRepoId || !cloned) return;
    const ws = useWorkspace.getState();
    if (ws.status === "error" || ws.status === "unscanned" || (ws.status === "ready" && ws.tree.length === 0)) void loadRepo(activeRepoId, true);
  }, [cloned, activeRepoId, loadRepo]);

  // Live: a newer scan with results finished for this repo — show its findings (loadRepo reloads only when the
  // findings shown came from an older scan, also when the workspace was left and opened again meanwhile).
  const reviewed = useApp((s) => s.queue.findLast((j) => j.repoId === s.activeRepoId && api.hasResults(j))?.id);
  useEffect(() => {
    if (!LIVE || !activeRepoId || !reviewed) return;
    const ws = useWorkspace.getState();
    // Already showing this repository: take the new scan in place (store/sync.ts), so nothing blanks. Otherwise load it.
    if (ws.status === "ready" && ws.repoId === activeRepoId) void useSync.getState().syncToHead(activeRepoId, "scan");
    else void loadRepo(activeRepoId);
  }, [reviewed, activeRepoId, loadRepo]);

  // The branch on screen is watched while this tab is visible: GitHub's head moving is pushed here and the workbench follows (store/sync.ts).
  const watchedBranch = useApp((s) => {
    const r = s.repos.find((x) => x.id === s.activeRepoId);
    return r ? (r.viewedBranch ?? r.defaultBranch) : null;
  });
  useEffect(() => {
    if (!activeRepoId || !watchedBranch) return;
    useSync.getState().watch(activeRepoId, watchedBranch);
    return () => useSync.getState().unwatch();
  }, [activeRepoId, watchedBranch]);

  // Narrow screens: collapse the explorer (and AI panel) so the editor stays primary.
  // Applies on load and whenever the window shrinks past a breakpoint; panels can still be reopened.
  useEffect(() => {
    const rules = [
      [window.matchMedia("(max-width: 1023px)"), "sidebar"],
      [window.matchMedia("(max-width: 1279px)"), "ai"],
    ] as const;
    const offs = rules.map(([mq, panel]) => {
      if (mq.matches) setPanel(panel, false);
      const on = (e: MediaQueryListEvent) => e.matches && setPanel(panel, false);
      mq.addEventListener("change", on);
      return () => mq.removeEventListener("change", on);
    });
    return () => offs.forEach((off) => off());
  }, [setPanel]);

  // The workspace's own keys (Save, Close tab, next and previous finding), with the user's rebindings. Monaco runs them
  // itself while it has focus (CodeEditor). Ctrl+W is reserved by browsers (closes the browser tab), so Alt+W closes an
  // editor tab by default.
  useEffect(() => {
    const onKey = async (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector("dialog:modal")) return;
      const chord = chordOf(e);
      const s = chord ? commandFor(chord, useSettings.getState()["keyboard.bindings"]) : undefined;
      if (!s || (!chord!.startsWith("Mod+") && inField(e.target))) return;
      const ws = useWorkspace.getState();
      if (s.id === "next-finding" || s.id === "prev-finding") {
        if (typing(e.target)) return;
        e.preventDefault();
        await ws.stepFinding(s.id === "next-finding" ? 1 : -1);
      } else if (s.id === "close-tab") {
        e.preventDefault();
        if (ws.activeTab) useEditorGroups.getState().closeEditors([ws.activeTab]);
      } else if (s.id === "save") {
        e.preventDefault();
        if (ws.activeTab && (await ws.saveBuffer(ws.activeTab))) toast(`Saved ${splitKey(ws.activeTab).path.split("/").pop()}`, { tone: "success" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // A mouse's side buttons are Go Back and Go Forward here, not the browser's (the browser acts on the button's release).
  useEffect(() => {
    const onUp = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      if (!document.querySelector("dialog:modal")) void useNavigation.getState().go(e.button === 3 ? -1 : 1);
    };
    window.addEventListener("mouseup", onUp);
    return () => window.removeEventListener("mouseup", onUp);
  }, []);

  if (reposStatus === "ready" && !activeRepoId) {
    return <EmptyState icon={FolderGit2} title="No repository selected" description="Add a repository from the dashboard to start reviewing." className="h-full" />;
  }
  if (status === "unscanned") return <NotScanned repoId={activeRepoId} className="h-full" />;
  if (status === "error") {
    return (
      <ErrorState
        title="Couldn't open this repository"
        description="Check your connection and try again."
        onRetry={() => activeRepoId && loadRepo(activeRepoId)}
        className="h-full"
      />
    );
  }
  return <EditorArea />;
}
