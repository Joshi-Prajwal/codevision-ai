"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { Evidence } from "@/lib/types";
import { cn } from "@/lib/cn";
import { evidenceMeta } from "./badges";

/** One sentence per evidence tier, for the tier explainer. */
export const TIER_SENTENCES: Record<Evidence, string> = {
  deterministic: "A fixed rule matched this code; no model was involved.",
  ai: "The analysis engine's opinion: check it against the code before acting.",
  validated: "Proven in the sandbox with a proof-of-concept or passing tests.",
};
const ORDER: Evidence[] = ["deterministic", "ai", "validated"];
const NAME: Record<Evidence, string> = { deterministic: "Deterministic", ai: "AI suggestion", validated: "Validated" };

/** The evidence badge as a button: it opens a small explainer of the three tiers, with this finding's tier in full contrast. */
export function EvidenceTierButton({ evidence, className, onOpenChange }: { evidence: Evidence; className?: string; onOpenChange?: (open: boolean) => void }) {
  const m = evidenceMeta[evidence];
  const [open, setOpenState] = useState(false);
  const id = useId();
  const wrap = useRef<HTMLSpanElement>(null);
  // It closes only on Esc, a click outside it, or the badge; whoever hosts it (the editor's finding card) hears every change.
  const report = useRef(onOpenChange);
  useEffect(() => {
    report.current = onOpenChange;
  });
  const setOpen = (next: boolean | ((o: boolean) => boolean)) =>
    setOpenState((o) => {
      const value = typeof next === "function" ? next(o) : next;
      if (value !== o) queueMicrotask(() => report.current?.(value));
      return value;
    });

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [open]);

  return (
    <span ref={wrap} className="relative inline-flex">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        aria-label={`${m.label}: what this tier means`}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && open) {
            e.stopPropagation(); // close the explainer first, the card on the next Esc
            setOpen(false);
          }
        }}
        className={cn("inline-flex h-5 cursor-pointer items-center gap-1 rounded-sm border px-1.5 text-caption font-medium hover:brightness-110", m.className, className)}
      >
        <m.icon size={12} aria-hidden />
        {m.label}
      </button>
      {open && (
        <span
          id={id}
          role="note"
          aria-label="Evidence tiers"
          className="absolute top-full left-0 z-10 mt-1.5 flex w-64 flex-col gap-1.5 glass-popover rounded-md border border-border p-2.5 text-callout"
        >
          {ORDER.map((t) => (
            <span key={t} className={cn("leading-snug", t === evidence ? "text-text" : "text-muted")}>
              <strong className={cn("font-semibold", t === evidence && "text-text")}>{NAME[t]}:</strong> {TIER_SENTENCES[t]}
            </span>
          ))}
        </span>
      )}
    </span>
  );
}
