"use client";

import type { useRouter } from "next/navigation";
import { toast } from "@/components/ui";
import { useApp } from "@/store/app";
import { useAssistant } from "@/store/assistant";
import { splitKey, useWorkspace } from "@/store/workspace";
import { MAX_GROUPS, useEditorGroups } from "@/store/editorGroups";
import { useNavigation } from "@/store/navigation";
import { saveSettings } from "@/lib/settings/save";
import { useSettings } from "@/store/settings";

// Every palette command and global shortcut runs through here, so a command behaves the
// same whether it's clicked in the palette, pressed as a shortcut, or sent from the editor.

export type Router = ReturnType<typeof useRouter>;

export type CommandId =
  | "palette"
  | "shortcuts"
  | "toggle-sidebar"
  | "source-control"
  | "pull-requests"
  | "toggle-bottom"
  | "toggle-ai"
  | "focus-terminal"
  | "go-file"
  | "go-finding"
  | "go-symbol"
  | "go-repo-symbol"
  | "split-editor"
  | "focus-group-1"
  | "focus-group-2"
  | "focus-group-3"
  | "move-to-next-group"
  | "compare-with"
  | "search-files"
  | "go-security"
  | "go-history"
  | "run-scan"
  | "ask-ai"
  | "approve-fix"
  | "export-pdf"
  | "next-tab"
  | "prev-tab"
  | "go-back"
  | "go-forward"
  | "customize-layout"
  | "assistant-focus"
  | "assistant-new"
  | "assistant-history"
  | "show-opened"
  | "close-all"
  | "close-saved"
  | "toggle-preview"
  | "lock-group"
  | "configure-editors"
  | "reopen-closed";

const onIde = () => window.location.pathname === "/workspace";

/** Wait for an element that mounts a moment later (panels, the terminal). */
function focusWhenReady(selector: string, tries = 30) {
  const el = document.querySelector<HTMLElement>(selector);
  if (el) return el.focus();
  if (tries > 0) requestAnimationFrame(() => focusWhenReady(selector, tries - 1));
}

function cycleTab(dir: 1 | -1) {
  const { tabs: all, activeTab, setActiveTab } = useWorkspace.getState();
  // Only the active repository's tabs are shown; never cycle into another repo's hidden tabs.
  const repoId = useApp.getState().activeRepoId;
  const tabs = all.filter((k) => splitKey(k).repoId === repoId);
  if (!onIde() || tabs.length < 2 || !activeTab) return;
  const i = tabs.indexOf(activeTab);
  setActiveTab(tabs[(i + dir + tabs.length) % tabs.length]);
}

/** Selection (or cursor line) in the editor as a chat prompt. */
function askAboutSelection() {
  const ws = useWorkspace.getState();
  const app = useApp.getState();
  app.setPanel("ai", true);
  useWorkspace.setState({ aiTab: "chat" });
  if (!ws.activeTab) return;
  const file = splitKey(ws.activeTab).path.split("/").pop();
  const sel = ws.selection;
  const line = sel?.startLine ?? ws.cursor?.line;
  if (!line) return;
  const range = sel && sel.endLine > sel.startLine ? `lines ${sel.startLine}–${sel.endLine}` : `line ${line}`;
  // "line N" leads the prompt so the review engine anchors on the finding there.
  void ws.sendChat(`Explain line ${line} of ${file}${range.startsWith("lines") ? ` (selected ${range})` : ""}`);
}

/** The assistant's own commands: open the side panel on the assistant, then tell the panel (it may mount a moment later). */
function assistantCommand(id: string, router: Router) {
  if (!onIde()) router.push("/workspace");
  useApp.getState().setPanel("ai", true);
  useWorkspace.setState({ aiTab: "chat" });
  useAssistant.getState().setView("assistant");
  const tell = (tries: number) =>
    document.querySelector('[aria-label="Message the assistant"], [aria-label="Conversation history"]') || tries <= 0
      ? window.dispatchEvent(new CustomEvent("cv-assistant-command", { detail: id }))
      : requestAnimationFrame(() => tell(tries - 1));
  tell(60);
}

export function runCommand(id: CommandId, router: Router) {
  const app = useApp.getState();
  const repo = app.repos.find((r) => r.id === app.activeRepoId);
  switch (id) {
    case "palette":
      return app.paletteOpen ? app.setPaletteOpen(false) : app.openPalette();
    case "shortcuts":
      return app.setShortcutsOpen(!app.shortcutsOpen);
    case "toggle-sidebar":
      return app.togglePanel("sidebar");
    case "source-control":
    case "pull-requests": {
      const view = id === "source-control" ? "scm" : "pulls";
      if (!onIde()) {
        app.setSidebarViewOpen(view);
        return router.push("/workspace");
      }
      return app.showSidebarView(view);
    }
    case "toggle-bottom":
      return app.togglePanel("bottom");
    case "customize-layout":
      return window.dispatchEvent(new CustomEvent("cv-layout-menu"));
    case "assistant-focus":
    case "assistant-new":
    case "assistant-history":
      return assistantCommand(id, router);
    case "toggle-ai":
      return app.togglePanel("ai");
    case "focus-terminal":
      if (!onIde()) router.push("/workspace");
      app.setBottomTab("terminal");
      return focusWhenReady('[data-terminal-focus]');
    case "go-file":
      return app.openPalette("files");
    case "go-finding":
      return app.openPalette("findings");
    case "go-symbol":
      return app.openPalette("symbols");
    case "split-editor":
      return onIde() && useEditorGroups.getState().split();
    case "focus-group-1":
    case "focus-group-2":
    case "focus-group-3": {
      if (!onIde()) return;
      const i = Number(id.slice(-1)) - 1;
      useEditorGroups.getState().focus(i);
      return focusWhenReady(`[data-group="${i}"] .monaco-editor textarea, [data-group="${i}"] [role="tab"][aria-selected="true"]`);
    }
    case "move-to-next-group": {
      const g = useEditorGroups.getState();
      const active = useWorkspace.getState().activeTab;
      if (!onIde() || !active) return;
      if (g.focused === g.groups.length - 1) {
        if (g.groups.length >= MAX_GROUPS) return toast("Three editor groups at most", { tone: "info" });
        g.split();
        return useEditorGroups.getState().moveTab(active, g.focused, g.focused + 1);
      }
      return g.moveTab(active, g.focused, g.focused + 1);
    }
    case "show-opened":
      return onIde() && useEditorGroups.getState().setOpenedList(true);
    case "close-all": {
      const g = useEditorGroups.getState();
      return onIde() && g.requestClose(g.group(g.focused).tabs, "all");
    }
    case "close-saved":
      return onIde() && useEditorGroups.getState().closeSaved();
    case "toggle-preview": {
      const on = !useSettings.getState()["workbench.editor.enablePreview"];
      useEditorGroups.getState().announce(on ? "Preview editors on" : "Preview editors off");
      return void saveSettings({ "workbench.editor.enablePreview": on }).catch((e: unknown) => toast("Couldn't save the setting", { tone: "error", description: e instanceof Error ? e.message : undefined }));
    }
    case "lock-group":
      return onIde() && useEditorGroups.getState().toggleLock();
    case "configure-editors":
      return router.push("/settings?section=all&setting=workbench.editor.enablePreview");
    case "reopen-closed":
      return onIde() && void useEditorGroups.getState().reopenClosed();
    case "compare-with":
      if (!onIde()) router.push("/workspace");
      return useEditorGroups.getState().setCompareOpen(true);
    case "go-repo-symbol":
      return app.openPalette("repo-symbols");
    case "search-files":
      // The Search view, its query focused (opened in the workspace from anywhere).
      useWorkspace.setState((s) => ({ searchFocus: s.searchFocus + 1 }));
      if (!onIde()) {
        app.setSidebarViewOpen("search");
        return router.push("/workspace");
      }
      return app.setSidebarViewOpen("search");
    case "go-security":
      return router.push("/security");
    case "go-history":
      return router.push("/history");
    case "run-scan":
      if (!repo) return toast("Pick a repository first", { tone: "info" });
      void app.rescan(repo.id, true).then(  // "Run full scan": not an incremental one
        () =>
          toast(`Scan queued · ${repo.name}`, {
            // Live scans don't claim a sandbox until the security engine is connected.
            description: LIVE ? "You'll get a notification when it finishes." : "Runs in an isolated sandbox; you'll get a notification when it finishes.",
            tone: "success",
          }),
        (e: unknown) => toast("Couldn't start a scan", { tone: "error", description: e instanceof Error ? e.message : undefined }),
      );
      return;
    case "ask-ai":
      if (!onIde()) router.push("/workspace");
      return askAboutSelection();
    case "approve-fix":
      if (app.approveTarget) return app.approveTarget.run();
      return toast("No fix open", { description: "Open a suggested fix to review and approve it.", tone: "info" });
    case "export-pdf":
      if (LIVE && !window.location.pathname.startsWith("/security/")) return toast("Reports aren't available yet", { description: "Final reports aren't built; the security report has its own PDF button.", tone: "info" });
      if (window.location.pathname.startsWith("/reports/")) return window.print();
      if (!repo) return toast("Pick a repository first", { tone: "info" });
      return router.push(`/reports/${repo.id}?print=1`);
    case "next-tab":
      return cycleTab(1);
    case "prev-tab":
      return cycleTab(-1);
    // In the workspace, through the places you have been; elsewhere, the page before.
    case "go-back":
      return onIde() ? void useNavigation.getState().go(-1) : router.back();
    case "go-forward":
      return onIde() ? void useNavigation.getState().go(1) : router.forward();
  }
}
