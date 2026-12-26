"use client";

import { invalidReason, SETTING, type SettingKey, type SettingValues } from "@/lib/settings/registry";
import * as api from "@/services/api";
import { useApp } from "@/store/app";
import { useSettings } from "@/store/settings";

/** A change to settings: a value sets a key, `null` resets it to the registry's default. */
export type SettingsPatch = { [K in SettingKey]?: SettingValues[K] | null };

/** Why a patch can't be saved (unknown key or invalid value, one line per key), or null. */
export function patchProblems(patch: Record<string, unknown>): string | null {
  const wrong = Object.entries(patch).flatMap(([k, v]) => {
    const def = SETTING[k];
    if (!def) return [`${k} isn't a setting`];
    const why = v === null ? null : invalidReason(def, v);
    return why ? [`${k} ${why}`] : [];
  });
  return wrong.length ? wrong.join("; ") : null;
}

/** Apply a patch in this browser at once, then save it to the account (live: PUT /settings). Refused before anything
 * changes when a key is unknown or a value invalid; rejects with the API's reason if the account refuses it. */
export function saveSettings(patch: SettingsPatch): Promise<void> {
  const problem = patchProblems(patch);
  if (problem) return Promise.reject(new Error(problem));
  const local = Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, v === null ? structuredClone(SETTING[k]!.default) : v])) as Partial<SettingValues>;
  const theme = local["workbench.colorTheme"];
  delete local["workbench.colorTheme"];
  useSettings.getState().set(local);
  if (theme) useApp.getState().setTheme(theme); // (also keeps the settings store's copy)
  return api.updateSettings(patch).then(() => undefined);
}
