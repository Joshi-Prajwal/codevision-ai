"use client";

import { runCommand, type Router } from "@/components/shell/commands";
import type { DropdownItem } from "@/components/ui";
import { toast } from "@/components/ui";
import { otherTargets, rightTargets, savedTargets } from "@/lib/editorTabs";
import { bindingLabel, bindingsOf, isMacPlatform } from "@/lib/shortcuts";
import { useApp } from "@/store/app";
import { useEditorGroups } from "@/store/editorGroups";
import { useSettings } from "@/store/settings";
import { splitKey, useWorkspace, type FileKey } from "@/store/workspace";

function copy(text: string, what: string) {
  void navigator.clipboard.writeText(text).then(
    () => toast(`${what} copied`, { tone: "info", description: text }),
    () => toast(`Couldn't copy the ${what.toLowerCase()}`, { tone: "error", description: text }),
  );
}

/** The right-click menu of a tab (the group is the focused one: pressing on a tab focuses its group). */
export function tabMenuItems(key: FileKey, router: Router): DropdownItem[] {
  const groups = useEditorGroups.getState();
  const g = groups.group(groups.focused);
  const { path, repoId } = splitKey(key);
  const app = useApp.getState();
  const settings = useSettings.getState();
  const repo = app.repos.find((r) => r.id === repoId);
  const clone = repo ? settings["git.localClonePaths"][repo.fullName] : undefined;
  const hint = (id: string) => {
    const b = bindingsOf(id, settings["keyboard.bindings"])[0];
    return b ? bindingLabel(b, isMacPlatform() ? "mac" : "win") : undefined;
  };
  const { buffers } = useWorkspace.getState();
  const dirty = (k: FileKey) => !!buffers[k] && buffers[k].content !== buffers[k].saved;
  const others = otherTargets(g, key);
  const right = rightTargets(g, key);
  const pinned = g.pinned.includes(key);
  return [
    { label: "Close", hint: hint("close-tab"), onSelect: () => groups.requestClose([key], "one") },
    { label: "Close Others", disabled: !others.length, onSelect: () => groups.requestClose(others, "some") },
    { label: "Close to the Right", disabled: !right.length, onSelect: () => groups.requestClose(right, "some") },
    { label: "Close Saved", hint: hint("close-saved"), disabled: !savedTargets(g, dirty).length, onSelect: () => runCommand("close-saved", router) },
    { label: "Close All", hint: hint("close-all"), onSelect: () => runCommand("close-all", router) },
    { type: "separator" },
    { label: "Copy Path", onSelect: () => copy(`${clone ?? repo?.fullName ?? repoId}/${path}`, "Path") },
    { label: "Copy Relative Path", onSelect: () => copy(path, "Relative path") },
    {
      label: "Reveal in Explorer",
      onSelect: () => {
        useWorkspace.getState().setActiveTab(key);
        app.setSidebarViewOpen("explorer");
        useWorkspace.setState({ revealInExplorer: { path, nonce: Date.now() } });
      },
    },
    { type: "separator" },
    { label: pinned ? "Unpin Tab" : "Pin Tab", onSelect: () => (pinned ? groups.unpin(key) : groups.pin(key)) },
    ...(g.preview === key ? [{ label: "Keep Open", onSelect: () => groups.keepOpen(key) }] : []),
    {
      label: "Split Right",
      disabled: groups.groups.length >= 3,
      onSelect: () => {
        useWorkspace.getState().setActiveTab(key);
        groups.split();
      },
    },
    { type: "separator" },
    { label: "Reopen Closed Editor", hint: hint("reopen-closed"), disabled: !g.closed?.length, onSelect: () => runCommand("reopen-closed", router) },
  ];
}
