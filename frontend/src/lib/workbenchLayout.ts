"use client";

// The workspace layout as the person chose it, saved per account (Settings → All settings → Workbench → Layout): which panels
// show, which side the primary sidebar and the secondary panel sit on, and whether the bottom panel is maximised. The top bar's
// layout controls and the panels' own toggles and shortcuts change it; a new account gets the calm default (explorer, editor
// and the secondary panel; the bottom panel closed).

import { useEffect, useLayoutEffect } from "react";
import { saveSettings, type SettingsPatch } from "@/lib/settings/save";
import { useApp, type PanelName } from "@/store/app";
import { useSettings } from "@/store/settings";
import { useWorkspace } from "@/store/workspace";

export type LayoutPreset = "default" | "focus" | "review";

const VISIBLE: Record<PanelName, "workbench.layout.sidebarVisible" | "workbench.layout.secondaryVisible" | "workbench.layout.panelVisible"> = {
  sidebar: "workbench.layout.sidebarVisible",
  ai: "workbench.layout.secondaryVisible",
  bottom: "workbench.layout.panelVisible",
};

export const PRESETS: Record<LayoutPreset, { label: string; patch: SettingsPatch }> = {
  default: { label: "Default", patch: { "workbench.layout.sidebarVisible": true, "workbench.layout.secondaryVisible": true, "workbench.layout.panelVisible": false, "workbench.layout.panelMaximized": false } },
  focus: { label: "Focus on code", patch: { "workbench.layout.sidebarVisible": false, "workbench.layout.secondaryVisible": false, "workbench.layout.panelVisible": false, "workbench.layout.panelMaximized": false } },
  review: { label: "Review", patch: { "workbench.layout.sidebarVisible": false, "workbench.layout.secondaryVisible": true, "workbench.layout.panelVisible": true, "workbench.layout.panelMaximized": false } },
};

const save = (patch: SettingsPatch) => void saveSettings(patch).catch(() => undefined); // applied here at once; the account copy follows

export function applyPreset(preset: LayoutPreset) {
  save(PRESETS[preset].patch);
  if (preset === "review") useWorkspace.getState().setAiTab("findings");
}

/** Every layout choice back to the default (both sides included). */
export function resetLayout() {
  save({
    "workbench.layout.sidebarVisible": null,
    "workbench.layout.secondaryVisible": null,
    "workbench.layout.panelVisible": null,
    "workbench.layout.panelMaximized": null,
    "workbench.layout.sidebarSide": null,
    "workbench.layout.secondarySide": null,
  });
}

export const setLayout = save;

const PHONE = "(max-width: 767px)";

/** Keeps the open panels and the saved layout in step, both ways: a saved change opens or closes the panels, and opening or
 * closing a panel (toggle, shortcut, drag) is saved. On a phone the side panels are drawers over the editor: opening one there
 * is not saved as the layout. */
export function useLayoutSync() {
  const sidebar = useSettings((s) => s["workbench.layout.sidebarVisible"]);
  const secondary = useSettings((s) => s["workbench.layout.secondaryVisible"]);
  const bottom = useSettings((s) => s["workbench.layout.panelVisible"]);
  // A layout effect: on mount it runs before the pages' own effects, so a page that opens a panel (a running scan's log)
  // isn't undone by the saved layout arriving after it.
  useLayoutEffect(() => {
    const { setPanel } = useApp.getState();
    setPanel("sidebar", sidebar);
    setPanel("bottom", bottom);
    if (!window.matchMedia(PHONE).matches) setPanel("ai", secondary);
  }, [sidebar, secondary, bottom]);
  useEffect(
    () =>
      useApp.subscribe((state, prev) => {
        // Only what the person did (a toggle, a shortcut, the activity rail, dragging a handle): never the app opening a panel, nor
        // the panel library reacting to its own layout while it starts up, which would overwrite the saved layout.
        if (state.panels === prev.panels || state.panelBy !== "user") return;
        const phone = window.matchMedia(PHONE).matches;
        const s = useSettings.getState();
        const patch: SettingsPatch = {};
        for (const name of Object.keys(VISIBLE) as PanelName[]) {
          if (name !== "bottom" && phone) continue;
          if (state.panels[name] !== prev.panels[name] && s[VISIBLE[name]] !== state.panels[name]) patch[VISIBLE[name]] = state.panels[name];
        }
        if (Object.keys(patch).length) save(patch);
      }),
    [],
  );
}
