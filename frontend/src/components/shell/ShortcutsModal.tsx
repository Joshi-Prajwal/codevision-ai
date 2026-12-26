"use client";

import { useState } from "react";
import Link from "next/link";
import { Keyboard, Search } from "lucide-react";
import { Kbd, Modal } from "@/components/ui";
import { MODAL_GROUPS, bindingLabel, bindingsOf, chords, keyLabel, shortcut, type Platform } from "@/lib/shortcuts";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";
import { useSettings } from "@/store/settings";
import { useModKey } from "./shortcuts";

/** One binding as keycaps ("" = no shortcut). */
export function Keys({ binding, platform }: { binding: string; platform: Platform }) {
  if (!binding) return <span className="text-callout text-dim">No shortcut</span>;
  return (
    <span className="flex shrink-0 items-center gap-1" aria-label={bindingLabel(binding, platform)}>
      {chords(binding)
        .flat()
        .map((k, i) => (
          <Kbd key={i} className="min-w-6 justify-center">
            {keyLabel(k, platform)}
          </Kbd>
        ))}
    </span>
  );
}

export function ShortcutsModal() {
  const open = useApp((s) => s.shortcutsOpen);
  const setOpen = useApp((s) => s.setShortcutsOpen);
  const detected: Platform = useModKey() === "⌘" ? "mac" : "win";
  const [picked, setPicked] = useState<Platform | null>(null);
  const platform = picked ?? detected;
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const user = useSettings((s) => s["keyboard.bindings"]);

  // The user's bindings (Settings → Keyboard shortcuts), not only the defaults.
  const groups = MODAL_GROUPS.map(({ group, ids }) => ({
    group,
    items: ids
      .map((id) => ({ ...shortcut(id)!, binding: bindingsOf(id, user)[0] ?? "" }))
      .filter((s) => !q || s.label.toLowerCase().includes(q) || bindingLabel(s.binding, platform).toLowerCase().includes(q) || s.binding.toLowerCase().includes(q)),
  })).filter((g) => g.items.length > 0);

  const close = () => {
    setOpen(false);
    setQuery("");
  };

  return (
    <Modal
      open={open}
      onClose={close}
      width={800}
      icon={Keyboard}
      title="Keyboard shortcuts"
      bleed
      headerSlot={
        <label className="flex h-8 w-56 items-center gap-2 rounded-field border border-glass-border bg-bg/60 px-2.5 focus-within:border-focus max-sm:hidden">
          <Search size={13} className="shrink-0 text-dim" aria-hidden />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search shortcuts"
            aria-label="Search shortcuts"
            className="min-w-0 flex-1 bg-transparent text-body outline-none placeholder:text-dim"
          />
        </label>
      }
      footer={
        <>
          <div role="radiogroup" aria-label="Keyboard layout" className="flex rounded-md border border-glass-border p-0.5">
            {(
              [
                ["win", "Windows / Linux"],
                ["mac", "macOS"],
              ] as const
            ).map(([p, label]) => (
              <button
                key={p}
                type="button"
                role="radio"
                aria-checked={platform === p}
                onClick={() => setPicked(p)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                    e.preventDefault();
                    setPicked(p === "win" ? "mac" : "win");
                    (e.currentTarget.parentElement?.querySelector(`[aria-checked="false"]`) as HTMLElement | null)?.focus();
                  }
                }}
                tabIndex={platform === p ? 0 : -1}
                className={cn("h-7 rounded-sm px-2.5 text-callout font-medium transition-colors", platform === p ? "bg-active text-text" : "text-muted hover:text-text")}
              >
                {label}
              </button>
            ))}
          </div>
          <span className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-callout text-dim">
            <Link href="/settings?section=keyboard" onClick={close} className="text-link underline-offset-2 hover:underline">
              Change shortcuts
            </Link>
            <span className="flex items-center gap-1.5">
              Open this anytime with <Keys binding={bindingsOf("shortcuts", user)[0] ?? ""} platform={platform} />
            </span>
          </span>
        </>
      }
    >
      {/* Narrow screens: search sits above the lists */}
      <label className="mx-6 mt-3 flex h-8 items-center gap-2 rounded-field border border-glass-border bg-bg/60 px-2.5 focus-within:border-focus sm:hidden">
        <Search size={13} className="shrink-0 text-dim" aria-hidden />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search shortcuts"
          aria-label="Search shortcuts"
          className="min-w-0 flex-1 bg-transparent text-body outline-none placeholder:text-dim"
        />
      </label>

      {groups.length === 0 ? (
        <p className="px-6 py-10 text-center text-body text-muted">No shortcuts match “{query.trim()}”.</p>
      ) : (
        <div className="grid gap-x-10 gap-y-6 px-6 pt-4 pb-6 sm:grid-cols-2">
          {groups.map((g) => (
            <section key={g.group} aria-labelledby={`sc-${g.group}`}>
              <h3 id={`sc-${g.group}`} className="mb-1.5 text-caption font-medium tracking-[.06em] text-dim uppercase">
                {g.group}
              </h3>
              <ul className="divide-y divide-glass-border border-t border-glass-border">
                {g.items.map((s) => (
                  <li key={s.id} className="flex items-center justify-between gap-4 py-2" title={s.note}>
                    <span className="text-body">
                      {s.label}
                      {s.note && <span className="sr-only">. {s.note}</span>}
                    </span>
                    <Keys binding={s.binding} platform={platform} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </Modal>
  );
}
