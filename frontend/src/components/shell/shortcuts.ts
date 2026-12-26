"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { bindingLabel, bindingsOf, chordOf, commandFor, isMacPlatform, sequenceStarts, typesText, type Platform } from "@/lib/shortcuts";
import { useApp } from "@/store/app";
import { useSettings } from "@/store/settings";
import { runCommand, type CommandId } from "./commands";

const noop = () => () => {};

/** "⌘" on Apple platforms, "Ctrl" elsewhere ("Ctrl" during SSR, so hydration matches). */
export function useModKey() {
  return useSyncExternalStore(noop, () => (isMacPlatform() ? "⌘" : "Ctrl"), () => "Ctrl");
}

export const usePlatform = (): Platform => (useModKey() === "⌘" ? "mac" : "win");

/** A command's bindings with the user's rebindings applied ([] = no shortcut). */
export function useBindings(id: string): string[] {
  const user = useSettings((s) => s["keyboard.bindings"]);
  return bindingsOf(id, user);
}

/** A command's first binding as a tooltip shows it ("Ctrl+Alt+N"), or undefined without one. */
export function useBindingHint(id: string): string | undefined {
  const binding = useBindings(id)[0];
  const platform = usePlatform();
  return binding ? bindingLabel(binding, platform) : undefined;
}

/** True while the user types into a field (plain keys and Alt combos must not fire there). */
export const typing = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));

const SEQUENCE_MS = 1000;
/** Commands this handler runs (the workspace runs Save, Close tab and the finding steps itself). */
const GLOBAL = new Set<string>([
  "palette", "shortcuts", "toggle-sidebar", "toggle-bottom", "toggle-ai", "focus-terminal", "source-control", "pull-requests", "export-pdf",
  "approve-fix", "ask-ai", "run-scan", "go-file", "search-files", "next-tab", "prev-tab", "go-back", "go-forward", "go-finding", "go-symbol", "go-repo-symbol", "go-security", "go-history",
  "split-editor", "focus-group-1", "focus-group-2", "focus-group-3", "move-to-next-group", "compare-with", "customize-layout", "assistant-focus", "assistant-new", "assistant-history",
  "show-opened", "close-all", "close-saved", "toggle-preview", "lock-group", "configure-editors", "reopen-closed",
]);
/** While the shortcuts dialog is open, only these still work (they toggle it or move on from it). */
const OVER_SHORTCUTS = new Set(["palette", "shortcuts"]);

/**
 * The one global keyboard handler. Keys come from lib/shortcuts.ts with the user's rebindings (Settings → Keyboard
 * shortcuts). A shortcut with Ctrl/⌘ works everywhere, even in fields (the editor forwards the ones it would otherwise
 * claim); one without (Alt combos, sequences, plain keys) never fires while typing.
 */
export function useShellShortcuts() {
  const router = useRouter();
  const routerRef = useRef(router);
  useEffect(() => {
    routerRef.current = router;
  });

  useEffect(() => {
    // First of all, so neither this handler nor the code editor takes a character typed with AltGr for a Ctrl+Alt shortcut (the key still types).
    const onAltGr = (e: KeyboardEvent) => {
      if (typesText(e)) e.stopPropagation();
    };
    window.addEventListener("keydown", onAltGr, true);
    let pending: { chord: string; at: number } | null = null;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat) return;
      const chord = chordOf(e);
      if (!chord) return;
      const user = useSettings.getState()["keyboard.bindings"];
      const { shortcutsOpen, paletteOpen, approveTarget } = useApp.getState();
      // Any other modal (Add repository, report draft, validation drawer…) blocks every shortcut, so nothing acts on the
      // page behind it. Overlays own the keyboard while open (they handle Esc and navigation themselves).
      if (!shortcutsOpen && document.querySelector("dialog:modal")) return;
      const withMod = chord.startsWith("Mod+");
      const busy = typing(e.target) || shortcutsOpen || paletteOpen;

      const sequence = pending && Date.now() - pending.at < SEQUENCE_MS ? `${pending.chord} ${chord}` : null;
      pending = null;
      const s = (sequence && commandFor(sequence, user)) || commandFor(chord, user);
      // (an Alt shortcut marked "anywhere", such as Alt+1 for an editor group, works while typing too)
      if (!withMod && busy && !(s?.when === "anywhere" && !shortcutsOpen && !paletteOpen)) {
        // Go Back and Go Forward do nothing while typing here, and the browser's own Back must not take the page away instead.
        if ((s?.id === "go-back" || s?.id === "go-forward") && window.location.pathname === "/workspace" && !isMacPlatform()) e.preventDefault();
        return;
      }
      if (!s || !GLOBAL.has(s.id)) {
        if (!sequence && !busy && sequenceStarts(user).has(chord)) pending = { chord, at: Date.now() };
        return;
      }
      if (shortcutsOpen && !OVER_SHORTCUTS.has(s.id)) return;
      if (s.id === "approve-fix" && !approveTarget) return; // (Ctrl+Enter keeps its meaning in fields otherwise)
      e.preventDefault();
      runCommand(s.id as CommandId, routerRef.current);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keydown", onAltGr, true);
    };
  }, []);
}
