"use client";

import { useLayoutEffect, useRef } from "react";
import { create } from "zustand";
import { CircleCheck, CircleX, Info, TriangleAlert, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { prefersReducedMotion } from "@/lib/motion";

type ToastTone = "info" | "success" | "warning" | "error";

interface ToastItem {
  id: number;
  title: string;
  description?: string;
  tone: ToastTone;
  action?: { label: string; onClick: () => void };
  /** How long it stays by itself, in ms, where the default is not right (an action that only makes sense for a moment). */
  duration?: number;
  /** Fading out: already gone for assistive technology and the pointer. */
  leaving?: boolean;
}

const useToasts = create<{ items: ToastItem[] }>(() => ({ items: [] }));
let nextId = 1;

/** How long a toast stays by itself, or null when it stays until dismissed (an error, or a toast with an action and no duration). */
export function autoDismissMs(t: Pick<ToastItem, "tone" | "action" | "duration">): number | null {
  return t.duration ?? (t.tone === "error" || t.action ? null : 5000);
}

// Each auto-dismissing toast's timer: the time left, paused while the pointer is over the stack or focus is in it.
const timers = new Map<number, { left: number; started: number; handle?: ReturnType<typeof setTimeout> }>();
const EXIT_MS = 140; // about 70 % of the 200 ms entry

function run(id: number) {
  const t = timers.get(id);
  if (!t) return;
  t.started = Date.now();
  t.handle = setTimeout(() => dismissToast(id), t.left);
}
function pause(id: number) {
  const t = timers.get(id);
  if (!t?.handle) return;
  clearTimeout(t.handle);
  t.handle = undefined;
  t.left = Math.max(0, t.left - (Date.now() - t.started));
}

export function dismissToast(id: number) {
  const t = timers.get(id);
  if (t?.handle) clearTimeout(t.handle);
  timers.delete(id);
  const gone = () => useToasts.setState((s) => ({ items: s.items.filter((x) => x.id !== id) }));
  if (prefersReducedMotion()) return gone();
  useToasts.setState((s) => ({ items: s.items.map((x) => (x.id === id ? { ...x, leaving: true } : x)) }));
  setTimeout(gone, EXIT_MS);
}

/** Show a toast. Errors and toasts with an action stay until dismissed; others close after 5 s, paused while hovered or focused. */
export function toast(title: string, opts: { description?: string; tone?: ToastTone; action?: ToastItem["action"]; duration?: number } = {}) {
  const item: ToastItem = { id: nextId++, title, description: opts.description, tone: opts.tone ?? "info", action: opts.action, duration: opts.duration };
  useToasts.setState((s) => {
    const items = [...s.items, item];
    for (const old of items.slice(0, -4)) timers.delete(old.id);
    return { items: items.slice(-4) };
  });
  const ms = autoDismissMs(item);
  if (ms !== null) {
    timers.set(item.id, { left: ms, started: Date.now() });
    run(item.id);
  }
  return item.id;
}

const icons = { info: Info, success: CircleCheck, warning: TriangleAlert, error: CircleX };
const iconTone = { info: "text-info", success: "text-success", warning: "text-warning", error: "text-error" };

export function Toaster() {
  const items = useToasts((s) => s.items);
  const listRef = useRef<HTMLDivElement>(null);
  const tops = useRef(new Map<string, number>());
  const hovered = useRef(false);
  const focused = useRef(false);
  const pauseAll = () => timers.forEach((_, id) => pause(id));
  const resumeAll = () => {
    if (hovered.current || focused.current) return;
    timers.forEach((t, id) => !t.handle && run(id));
  };

  // When a toast leaves, the others slide into their new place (FLIP: from where they were, by transform only).
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const next = new Map<string, number>();
    for (const el of Array.from(list.children) as HTMLElement[]) {
      const id = el.dataset.toast!;
      const top = el.offsetTop;
      next.set(id, top);
      const before = tops.current.get(id);
      if (before !== undefined && before !== top && !prefersReducedMotion())
        el.animate([{ transform: `translateY(${before - top}px)` }, { transform: "none" }], { duration: 200, easing: "cubic-bezier(0.25, 1.05, 0.4, 1)" });
    }
    tops.current = next;
  }, [items]);

  return (
    <div
      ref={listRef}
      aria-live="polite"
      onPointerEnter={() => {
        hovered.current = true;
        pauseAll();
      }}
      onPointerLeave={() => {
        hovered.current = false;
        resumeAll();
      }}
      onFocus={() => {
        focused.current = true;
        pauseAll();
      }}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        focused.current = false;
        resumeAll();
      }}
      className="pointer-events-none fixed right-4 bottom-10 z-(--z-toast) flex w-[min(360px,calc(100vw-32px))] flex-col gap-2"
    >
      {items.map((t) => {
        const Icon = icons[t.tone];
        return (
          <div
            key={t.id}
            data-toast={t.id}
            role={t.tone === "error" ? "alert" : "status"}
            aria-hidden={t.leaving || undefined}
            inert={t.leaving || undefined}
            className={cn(
              "flex items-start gap-3 glass-popover rounded-field border border-border p-3",
              t.leaving ? "pointer-events-none animate-[fade-out_140ms_var(--ease-in)_both]" : "pointer-events-auto animate-toast",
            )}
          >
            <Icon size={16} className={cn("mt-0.5", iconTone[t.tone], t.tone === "success" && "check-in")} aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="text-body font-medium">{t.title}</p>
              {t.description && <p className="mt-0.5 text-callout text-muted">{t.description}</p>}
              {t.action && (
                <button
                  type="button"
                  onClick={() => {
                    t.action!.onClick();
                    dismissToast(t.id);
                  }}
                  className="mt-1.5 rounded-xs text-callout font-medium text-link hover:underline"
                >
                  {t.action.label}
                </button>
              )}
            </div>
            <button
              type="button"
              aria-label="Dismiss notification"
              onClick={() => dismissToast(t.id)}
              className="relative rounded-sm p-0.5 text-dim transition-colors after:absolute after:-inset-[5px] hover:bg-hover hover:text-text max-sm:after:-inset-[13px]"
            >
              <X size={14} aria-hidden />
            </button>
          </div>
        );
      })}
    </div>
  );
}
