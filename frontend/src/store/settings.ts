"use client";

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { setDateFormat } from "@/lib/format";
import { applyGlass } from "@/lib/glass";
import { defaults, invalidReason, migrateFlat, SETTING, type SettingValues } from "@/lib/settings/registry";

// User settings, keyed by the settings registry (lib/settings/registry.ts): `useSettings((s) => s["editor.fontSize"])`.
// Cached in this browser (localStorage) and saved to the account by lib/settings/save.ts (live mode: GET/PUT /settings,
// per user). The theme is applied by the app store (it must apply before paint); this store keeps the chosen value.

export type EditorFont = SettingValues["editor.fontFamily"];

export const EDITOR_FONTS: Record<EditorFont, { label: string; stack: () => string }> = {
  jetbrains: {
    label: "JetBrains Mono",
    stack: () => `${getComputedStyle(document.documentElement).getPropertyValue("--font-jetbrains").trim()}, ui-monospace, monospace`,
  },
  system: { label: "System monospace", stack: () => `ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace` },
};

export const FONT_SIZE = { min: 11, max: 18 } as const;
/** Line height scales with size (rounded to whole pixels for crisp rows). */
export const lineHeightFor = (size: number) => Math.round(size * 1.6);

export type SettingsState = SettingValues & {
  set: (patch: Partial<SettingValues>) => void;
};

/** Reduce motion = same effect as the OS setting (see globals.css + lib/motion.ts). */
function applyReduceMotion(on: boolean) {
  if (typeof document === "undefined") return;
  if (on) document.documentElement.dataset.reduceMotion = "true";
  else delete document.documentElement.dataset.reduceMotion;
  try {
    localStorage.setItem("cv-reduce-motion", on ? "1" : "0"); // read by the before-paint script
  } catch {}
}

/** Saved settings (this browser's cache, or the account's) → the registry keys whose values are still valid. Old flat
 * names are migrated; unknown keys and invalid values are dropped (localStorage is user-editable). */
export function validSettings(saved: unknown): Partial<SettingValues> {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
  return Object.fromEntries(
    Object.entries(migrateFlat(saved as Record<string, unknown>)).filter(([k, v]) => SETTING[k] && invalidReason(SETTING[k], v) === null),
  ) as Partial<SettingValues>;
}

/** Only the settings themselves (not the store's functions). */
const onlyValues = (state: SettingsState): SettingValues => Object.fromEntries(Object.entries(state).filter(([k]) => k !== "set")) as SettingValues;
export const currentValues = (): SettingValues => onlyValues(useSettings.getState());

export const useSettings = create<SettingsState>()(
  persist(
    (set) => ({
      ...defaults(),
      set: (patch) => {
        if (patch["workbench.reduceMotion"] !== undefined) applyReduceMotion(patch["workbench.reduceMotion"]);
        if (patch["workbench.glassEffect"] !== undefined) applyGlass(patch["workbench.glassEffect"]);
        set(patch);
      },
    }),
    {
      name: "cv-settings",
      storage: createJSONStorage(() => localStorage),
      // Rehydrated from Providers after mount, so server and first client render match.
      skipHydration: true,
      partialize: onlyValues,
      merge: (persisted, current) => ({ ...current, ...validSettings(persisted) }),
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        applyReduceMotion(state["workbench.reduceMotion"]);
        applyGlass(state["workbench.glassEffect"]);
      },
    },
  ),
);

useSettings.subscribe((s) => setDateFormat(s["workbench.dateFormat"]));
