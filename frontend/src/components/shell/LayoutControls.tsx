"use client";

// The top bar's layout controls (workspace only): toggles for the primary sidebar, the bottom panel and the secondary panel,
// and Customize layout (sides, a maximised bottom panel, presets, reset). Saved per account (lib/workbenchLayout.ts). At phone
// width the toggles fold into the one menu.

import { useEffect, useState } from "react";
import { LayoutTemplate, PanelBottom, PanelLeft, PanelRight } from "lucide-react";
import { Dropdown, IconButton, type DropdownItem } from "@/components/ui";
import { applyPreset, PRESETS, resetLayout, setLayout, type LayoutPreset } from "@/lib/workbenchLayout";
import { useApp } from "@/store/app";
import { useSettings } from "@/store/settings";
import { useBindingHint } from "./shortcuts";

export function LayoutControls() {
  const panels = useApp((s) => s.panels);
  const togglePanel = useApp((s) => s.togglePanel);
  const sidebarSide = useSettings((s) => s["workbench.layout.sidebarSide"]);
  const secondarySide = useSettings((s) => s["workbench.layout.secondarySide"]);
  const maximised = useSettings((s) => s["workbench.layout.panelMaximized"]);
  const hints = { sidebar: useBindingHint("toggle-sidebar"), bottom: useBindingHint("toggle-bottom"), ai: useBindingHint("toggle-ai"), menu: useBindingHint("customize-layout") };
  // The shortcut opens whichever menu is showing: the full one, or the folded one at phone width.
  const [signal, setSignal] = useState({ desk: 0, phone: 0 });
  useEffect(() => {
    const open = () => setSignal((s) => (window.matchMedia("(max-width: 639px)").matches ? { ...s, phone: s.phone + 1 } : { ...s, desk: s.desk + 1 }));
    window.addEventListener("cv-layout-menu", open);
    return () => window.removeEventListener("cv-layout-menu", open);
  }, []);

  const SidebarIcon = sidebarSide === "left" ? PanelLeft : PanelRight;
  const SecondaryIcon = secondarySide === "left" ? PanelLeft : PanelRight;
  const layoutItems: DropdownItem[] = [
    { type: "label", label: "Secondary panel" },
    { label: "On the left", checked: secondarySide === "left", onSelect: () => setLayout({ "workbench.layout.secondarySide": "left" }) },
    { label: "On the right", checked: secondarySide === "right", onSelect: () => setLayout({ "workbench.layout.secondarySide": "right" }) },
    { type: "label", label: "Primary sidebar" },
    { label: "On the left", checked: sidebarSide === "left", onSelect: () => setLayout({ "workbench.layout.sidebarSide": "left" }) },
    { label: "On the right", checked: sidebarSide === "right", onSelect: () => setLayout({ "workbench.layout.sidebarSide": "right" }) },
    { type: "separator" },
    {
      label: "Maximise bottom panel",
      checked: maximised,
      // Maximising opens the bottom panel too; un-maximising leaves it open.
      onSelect: () => setLayout(maximised ? { "workbench.layout.panelMaximized": false } : { "workbench.layout.panelMaximized": true, "workbench.layout.panelVisible": true }),
    },
    { type: "separator" },
    { type: "label", label: "Presets" },
    ...(Object.keys(PRESETS) as LayoutPreset[]).map((p): DropdownItem => ({ label: PRESETS[p].label, onSelect: () => applyPreset(p) })),
    { type: "separator" },
    { label: "Reset layout", onSelect: resetLayout },
  ];
  const toggles: DropdownItem[] = [
    { type: "label", label: "Show" },
    { label: "Primary sidebar", icon: SidebarIcon, checked: panels.sidebar, hint: hints.sidebar, onSelect: () => togglePanel("sidebar") },
    { label: "Bottom panel", icon: PanelBottom, checked: panels.bottom, hint: hints.bottom, onSelect: () => togglePanel("bottom") },
    { label: "Secondary panel", icon: SecondaryIcon, checked: panels.ai, hint: hints.ai, onSelect: () => togglePanel("ai") },
    { type: "separator" },
  ];

  return (
    <>
      <div role="group" aria-label="Layout" className="flex items-center gap-0.5 max-sm:hidden">
        <IconButton icon={SidebarIcon} label="Toggle primary sidebar" shortcut={hints.sidebar} active={panels.sidebar} onClick={() => togglePanel("sidebar")} />
        <IconButton icon={PanelBottom} label="Toggle bottom panel" shortcut={hints.bottom} active={panels.bottom} onClick={() => togglePanel("bottom")} />
        <IconButton icon={SecondaryIcon} label="Toggle secondary panel" shortcut={hints.ai} active={panels.ai} onClick={() => togglePanel("ai")} />
        <Dropdown
          label="Customize layout"
          align="end"
          openSignal={signal.desk}
          menuClassName="min-w-56"
          triggerClassName="relative size-8 justify-center text-muted after:absolute hover:text-text"
          trigger={<LayoutTemplate size={16} aria-hidden />}
          items={layoutItems}
        />
      </div>
      <Dropdown
        label="Layout"
        align="end"
        openSignal={signal.phone}
        className="sm:hidden"
        menuClassName="min-w-56"
        triggerClassName="relative size-8 justify-center text-muted after:absolute after:-inset-1.5 hover:text-text"
        trigger={<LayoutTemplate size={16} aria-hidden />}
        items={[...toggles, ...layoutItems]}
      />
    </>
  );
}
