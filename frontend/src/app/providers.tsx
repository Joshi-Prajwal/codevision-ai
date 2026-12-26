"use client";

import { useEffect, type ReactNode } from "react";
import { LucideProvider } from "lucide-react";
import { Toaster } from "@/components/ui";
import { useApp, type ThemePref } from "@/store/app";
import { useSettings } from "@/store/settings";
import { watchTabVisibility } from "@/lib/loops";

export function Providers({ children }: { children: ReactNode }) {
  useEffect(() => {
    let pref: ThemePref = "system"; // the default follows the OS; a saved Dark or Light wins
    try {
      const saved = localStorage.getItem("cv-theme");
      if (saved === "light" || saved === "dark" || saved === "system") pref = saved;
    } catch {}
    useApp.setState({ theme: document.documentElement.dataset.theme === "light" ? "light" : "dark", themePref: pref });
    // (the theme that already applied before paint is this browser's; the settings store keeps the same value)
    void Promise.resolve(useSettings.persist.rehydrate()).then(() => useSettings.getState().set({ "workbench.colorTheme": pref }));
    // "System" theme follows OS changes live.
    const scheme = window.matchMedia("(prefers-color-scheme: light)");
    const onScheme = () => useApp.getState().themePref === "system" && useApp.getState().setTheme("system");
    scheme.addEventListener("change", onScheme);
    useApp.getState().loadSession();
    const unwatch = watchTabVisibility(); // every animation pauses while the tab is in the background
    // Reports print on light paper: switch tokens to the light theme for the print, then restore.
    let previous: string | undefined;
    const before = () => {
      previous = document.documentElement.dataset.theme;
      document.documentElement.dataset.theme = "light";
    };
    const after = () => {
      if (previous) document.documentElement.dataset.theme = previous;
      else delete document.documentElement.dataset.theme;
    };
    window.addEventListener("beforeprint", before);
    window.addEventListener("afterprint", after);
    return () => {
      unwatch();
      scheme.removeEventListener("change", onScheme);
      window.removeEventListener("beforeprint", before);
      window.removeEventListener("afterprint", after);
    };
  }, []);
  return (
    <LucideProvider size={16} strokeWidth={1.75}>
      {children}
      <Toaster />
    </LucideProvider>
  );
}
