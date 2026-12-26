"use client";

import { useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, ArrowRight, Columns2, Ellipsis, Lock, type LucideIcon } from "lucide-react";
import { Dropdown, IconButton, type DropdownItem } from "@/components/ui";
import { runCommand, type CommandId } from "@/components/shell/commands";
import { useBindingHint } from "@/components/shell/shortcuts";
import { savedTargets } from "@/lib/editorTabs";
import { cn } from "@/lib/cn";
import { MAX_GROUPS, useEditorGroups } from "@/store/editorGroups";
import { useCanGo } from "@/store/navigation";
import { useSettings } from "@/store/settings";
import { useWorkspace } from "@/store/workspace";

const NARROW = "(max-width: 639px)";
function useNarrow() {
  return useSyncExternalStore(
    (on) => {
      const mq = window.matchMedia(NARROW);
      mq.addEventListener("change", on);
      return () => mq.removeEventListener("change", on);
    },
    () => window.matchMedia(NARROW).matches,
    () => false,
  );
}

function ToolbarButton({ icon, label, shortcut, enabled, onClick }: { icon: LucideIcon; label: string; shortcut?: string; enabled: boolean; onClick: () => void }) {
  return (
    <IconButton
      icon={icon}
      size="sm"
      label={label}
      shortcut={shortcut}
      aria-disabled={!enabled || undefined}
      onClick={() => enabled && onClick()}
      // Stays focusable, so the arrow keys go through it and its name is read out; dimmed, and with no hover.
      className={cn("max-sm:hidden", !enabled && "cursor-default opacity-50 hover:bg-transparent hover:text-muted")}
    />
  );
}

/** The end of a group's tab row, which never scrolls with the tabs: Split, Go Back, Go Forward and More Actions... (on a phone, only
 * More Actions..., with the other three at the top of its menu). One tab stop; the arrow keys move inside it. */
export function EditorToolbar({ index, grouped, hasActive }: { index: number; grouped: boolean; hasActive: boolean }) {
  const router = useRouter();
  const ref = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState(0);
  const narrow = useNarrow();
  const count = useEditorGroups((s) => s.groups.length);
  const locked = useEditorGroups((s) => !!s.groups[index]?.locked);
  const previewOn = useSettings((s) => s["workbench.editor.enablePreview"]);
  const canBack = useCanGo(-1);
  const canForward = useCanGo(1);
  const canSplit = count < MAX_GROUPS && hasActive;
  // (only what the menu needs, so a keystroke in the editor doesn't render every toolbar)
  const canCloseSaved = useWorkspace(() => {
    const s = useWorkspace.getState();
    const g = useEditorGroups.getState().group(index);
    return savedTargets(g, (k) => !!s.buffers[k] && s.buffers[k].content !== s.buffers[k].saved).length > 0;
  });
  const hasTabs = useWorkspace(() => useEditorGroups.getState().group(index).tabs.length > 0);
  const hints = {
    split: useBindingHint("split-editor"),
    back: useBindingHint("go-back"),
    forward: useBindingHint("go-forward"),
    opened: useBindingHint("show-opened"),
    closeAll: useBindingHint("close-all"),
    closeSaved: useBindingHint("close-saved"),
    lock: useBindingHint("lock-group"),
  };

  const run = (id: CommandId) => {
    useEditorGroups.getState().focus(index);
    runCommand(id, router);
  };

  const items: DropdownItem[] = [
    ...(narrow
      ? ([
          { label: "Split Editor Right", hint: hints.split, disabled: !canSplit, onSelect: () => run("split-editor") },
          { label: "Go Back", hint: hints.back, disabled: !canBack, onSelect: () => run("go-back") },
          { label: "Go Forward", hint: hints.forward, disabled: !canForward, onSelect: () => run("go-forward") },
          { type: "separator" },
        ] satisfies DropdownItem[])
      : []),
    { label: "Show Opened Editors", hint: hints.opened, disabled: !hasTabs, onSelect: () => run("show-opened") },
    { type: "separator" },
    { label: "Close All", hint: hints.closeAll, disabled: !hasTabs, onSelect: () => run("close-all") },
    { label: "Close Saved", hint: hints.closeSaved, disabled: !canCloseSaved, onSelect: () => run("close-saved") },
    { type: "separator" },
    { label: "Enable Preview Editors", toggle: true, checked: previewOn, onSelect: () => run("toggle-preview") },
    { type: "separator" },
    { label: "Lock Group", toggle: true, checked: locked, hint: hints.lock, onSelect: () => run("lock-group") },
    { type: "separator" },
    { label: "Configure Editors", onSelect: () => run("configure-editors") },
  ];

  // Roving focus over what is on screen (a phone hides three of them): the buttons are found here, as the menu trigger is the Dropdown's own.
  const stops = () => Array.from(ref.current?.querySelectorAll<HTMLElement>('button:not([role^="menuitem"])') ?? []).filter((b) => b.getClientRects().length > 0);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey || (e.target as HTMLElement).closest('[role="menu"]')) return; // (Alt+Left is Go Back, also from here)
    const list = stops();
    const i = list.indexOf(e.target as HTMLElement);
    const to = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? list.length - 1 : null;
    if (to === null || i < 0) return;
    e.preventDefault();
    const n = (to + list.length) % list.length;
    setCurrent(n);
    list[n].focus();
  };
  // Every button but the current one leaves the tab order; written here because the trigger's tabindex is not a prop.
  const rove = (el: HTMLDivElement | null) => {
    ref.current = el;
    el?.querySelectorAll<HTMLElement>('button:not([role^="menuitem"])').forEach((b) => (b.tabIndex = -1));
    const list = el ? stops() : [];
    if (list.length) list[Math.min(current, list.length - 1)].tabIndex = 0;
  };

  return (
    <div ref={rove} role="toolbar" aria-label={grouped ? `Editor actions, group ${index + 1}` : "Editor actions"} onKeyDown={onKeyDown} className="flex shrink-0 items-center gap-0.5 pl-1">
      {locked && (
        <span role="img" aria-label="Group locked" title="Group locked" className="flex size-6 items-center justify-center text-muted">
          <Lock size={12} aria-hidden />
        </span>
      )}
      <ToolbarButton icon={Columns2} label="Split Editor Right" shortcut={hints.split} enabled={canSplit} onClick={() => run("split-editor")} />
      <ToolbarButton icon={ArrowLeft} label="Go Back" shortcut={hints.back} enabled={canBack} onClick={() => run("go-back")} />
      <ToolbarButton icon={ArrowRight} label="Go Forward" shortcut={hints.forward} enabled={canForward} onClick={() => run("go-forward")} />
      <Dropdown
        label="More Actions..."
        tooltip="More Actions..."
        align="end"
        items={items}
        trigger={<Ellipsis size={14} aria-hidden />}
        triggerClassName="relative size-6 justify-center text-muted after:absolute after:-inset-0.5 hover:text-text max-sm:after:-inset-2.5"
        menuClassName="min-w-72 max-sm:[&_[role^=menuitem]]:min-h-11"
      />
    </div>
  );
}
