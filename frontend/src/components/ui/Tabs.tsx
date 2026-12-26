"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";

export interface TabItem<T extends string> {
  id: T;
  label: string;
  icon?: LucideIcon;
  count?: number;
  /** Small activity dot (e.g. something running in this tab). */
  dot?: { label: string };
}

interface TabsProps<T extends string> {
  /** Unique prefix linking tabs to their panels (see TabPanel). */
  idPrefix: string;
  tabs: TabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  label: string;
  className?: string;
  size?: "sm" | "md" | "lg";
  /** Compact uppercase labels (IDE panels). */
  caps?: boolean;
}

/** Underline tabs. Arrow keys move and select (automatic activation). */
export function Tabs<T extends string>({ idPrefix, tabs, value, onChange, label, className, size = "md", caps }: TabsProps<T>) {
  const onKeyDown = (e: React.KeyboardEvent) => {
    const i = tabs.findIndex((t) => t.id === value);
    const next =
      e.key === "ArrowRight" ? (i + 1) % tabs.length
      : e.key === "ArrowLeft" ? (i - 1 + tabs.length) % tabs.length
      : e.key === "Home" ? 0
      : e.key === "End" ? tabs.length - 1
      : -1;
    if (next < 0) return;
    e.preventDefault();
    onChange(tabs[next].id);
    document.getElementById(`${idPrefix}-tab-${tabs[next].id}`)?.focus();
  };

  // One selection indicator per tab list, which slides to the selected tab (transform only: a translate and a scaleX of a
  // 100 px bar). It is placed without motion the first time, and follows size changes.
  const listRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLSpanElement>(null);
  const tabIds = tabs.map((t) => t.id).join("|"); // parents rebuild the array on every render; the ids are what matter
  useLayoutEffect(() => {
    const list = listRef.current;
    const bar = barRef.current;
    if (!list || !bar) return;
    const place = () => {
      const tab = list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      const inset = size === "lg" ? 0 : 8;
      bar.style.opacity = tab ? "1" : "0";
      if (tab) bar.style.transform = `translateX(${tab.offsetLeft + inset}px) scaleX(${Math.max(0, tab.offsetWidth - inset * 2) / 100})`;
    };
    place();
    const frame = requestAnimationFrame(() => (bar.style.transition = "transform 240ms var(--spring)"));
    const ro = new ResizeObserver(place);
    ro.observe(list);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, [value, tabIds, size]);

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={label}
      onKeyDown={onKeyDown}
      className={cn("relative flex items-stretch", size === "lg" ? "gap-6" : "gap-1", className)}
    >
      <span ref={barRef} aria-hidden data-tab-indicator className="pointer-events-none absolute bottom-0 left-0 h-0.5 w-[100px] origin-left rounded-full bg-accent opacity-0" />
      {tabs.map(({ id, label, icon: Icon, count, dot }) => {
        const selected = id === value;
        return (
          <button
            key={id}
            id={`${idPrefix}-tab-${id}`}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={`${idPrefix}-panel-${id}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(id)}
            className={cn(
              "relative flex items-center gap-1.5 font-medium whitespace-nowrap transition-colors",
              size === "sm" ? "h-8 px-2" : size === "lg" ? "h-11 px-0.5" : "h-9 px-2",
              caps ? "text-caption tracking-[0.04em] uppercase" : size === "sm" ? "text-callout" : "text-body",
              selected ? "text-text" : "text-muted hover:text-text",
            )}
          >
            {Icon && <Icon size={14} aria-hidden />}
            {label}
            {count !== undefined && (
              <span className="rounded-full bg-hover px-1.5 font-mono text-caption leading-4 tracking-normal text-muted">{count}</span>
            )}
            {dot && (
              <span className="size-1.5 rounded-full bg-warning motion-safe:animate-pulse">
                <span className="sr-only">{dot.label}</span>
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function TabPanel({ idPrefix, id, className, children }: { idPrefix: string; id: string; className?: string; children: ReactNode }) {
  return (
    <div role="tabpanel" id={`${idPrefix}-panel-${id}`} aria-labelledby={`${idPrefix}-tab-${id}`} tabIndex={0} className={className}>
      {children}
    </div>
  );
}
