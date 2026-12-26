"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Bell, CircleCheck, ScanLine, Settings2, ShieldAlert, XCircle, type LucideIcon } from "lucide-react";
import { EmptyState, IconButton } from "@/components/ui";
import { clockTime, timeAgo } from "@/lib/format";
import type { AppNotification } from "@/lib/types";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";
import { useSettings } from "@/store/settings";
import { useWorkspace } from "@/store/workspace";

const KIND: Record<AppNotification["kind"], { icon: LucideIcon; className: string; label: string }> = {
  critical_finding: { icon: ShieldAlert, className: "bg-error/14 text-error", label: "Critical finding" },
  validation_done: { icon: CircleCheck, className: "bg-success/14 text-success", label: "Validation" },
  scan_completed: { icon: ScanLine, className: "bg-hover text-muted", label: "Scan completed" },
  scan_failed: { icon: XCircle, className: "bg-error/14 text-error", label: "Scan failed" },
};

/** "2m ago · 14:16", or "Yesterday · 17:27". */
function when(iso: string) {
  const d = new Date(iso);
  const y = new Date();
  y.setDate(y.getDate() - 1);
  const yesterday = d.toDateString() === y.toDateString();
  return `${yesterday ? "Yesterday" : timeAgo(iso)} · ${clockTime(iso)}`;
}

export function NotificationsMenu() {
  const router = useRouter();
  const notifications = useApp((s) => s.notifications);
  const loadNotifications = useApp((s) => s.loadNotifications);
  const markRead = useApp((s) => s.markNotificationRead);
  const markAll = useApp((s) => s.markAllNotificationsRead);
  const notifyScan = useSettings((s) => s["notifications.scanCompleted"]);
  const notifyCritical = useSettings((s) => s["notifications.criticalFinding"]);
  const notifyValidation = useSettings((s) => s["notifications.validationDone"]);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void loadNotifications();
  }, [loadNotifications]);

  // Only kinds switched on in Settings → Notifications (failed scans follow "Scan completed").
  const shown = notifications.filter((n) =>
    n.kind === "critical_finding" ? notifyCritical : n.kind === "validation_done" ? notifyValidation : notifyScan,
  );
  const unread = shown.filter((n) => !n.read).length;

  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };

  // Open: focus the first item. Outside click or focus leaving closes it.
  useEffect(() => {
    if (!open) return;
    panelRef.current?.querySelector<HTMLElement>("[data-notification]")?.focus();
    const onDown = (e: PointerEvent) => !rootRef.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      return close();
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const items = Array.from(panelRef.current?.querySelectorAll<HTMLElement>("[data-notification]") ?? []);
    if (!items.length) return;
    e.preventDefault();
    const i = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : e.key === "ArrowDown" ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
    items[next].focus();
  };

  const openItem = (n: AppNotification) => {
    markRead(n.id);
    close(false);
    if (n.findingId && n.repoId) {
      useApp.getState().setActiveRepo(n.repoId);
      useApp.getState().setPanel("ai", true);
      useWorkspace.setState({ selectedFindingId: n.findingId, aiTab: "findings" });
      const ws = useWorkspace.getState();
      if (ws.repoId === n.repoId && ws.status === "ready") void ws.selectFinding(n.findingId, true);
      router.push("/workspace");
    } else if (n.href) router.push(n.href);
  };

  return (
    <div
      ref={rootRef}
      className="relative"
      onBlur={(e) => {
        if (open && !rootRef.current?.contains(e.relatedTarget as Node)) setOpen(false);
      }}
    >
      <IconButton
        ref={triggerRef}
        icon={Bell}
        label={unread ? `Notifications (${unread} unread)` : "Notifications"}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={open ? "bg-active text-text" : undefined}
        onClick={() => setOpen((o) => !o)}
      />
      {unread > 0 && <span className="pointer-events-none absolute top-1.5 right-1.5 size-2 rounded-full border-2 border-surface bg-text" aria-hidden />}

      {open && (
        <div
          ref={panelRef}
          role="dialog"
          aria-label="Notifications"
          onKeyDown={onKeyDown}
          className="glass-popover absolute top-full right-0 z-(--z-dropdown) mt-2 flex w-[min(400px,calc(100vw-24px))] origin-top-right animate-menu flex-col overflow-hidden rounded-field border border-border max-sm:-right-12"
        >
          <header className="flex items-center gap-2.5 border-b border-glass-border px-4 py-3">
            <h2 className="text-body font-semibold">Notifications</h2>
            {unread > 0 && <span className="rounded-full bg-hover px-1.75 py-0.5 font-mono text-caption leading-none text-muted">{unread} new</span>}
            <button
              type="button"
              onClick={() => {
                // This button disables itself; keep focus inside the menu instead of dropping it to <body>.
                panelRef.current?.querySelector<HTMLElement>("[data-notification]")?.focus();
                markAll();
              }}
              disabled={unread === 0}
              className="ml-auto rounded-xs text-callout font-medium text-link hover:underline disabled:pointer-events-none disabled:text-dim"
            >
              Mark all read
            </button>
          </header>

          {shown.length === 0 ? (
            <EmptyState icon={Bell} title="You're all caught up" description="New scan results and findings show up here." className="py-8" />
          ) : (
            <ul className="max-h-[min(420px,60vh)] overflow-auto py-1" aria-label="Recent notifications">
              {shown.map((n) => {
                const k = KIND[n.kind];
                return (
                  <li key={n.id}>
                    <button
                      type="button"
                      data-notification
                      onClick={() => openItem(n)}
                      className={cn(
                        "grid w-full grid-cols-[32px_minmax(0,1fr)_8px] gap-3 px-4 py-3 text-left transition-colors outline-none",
                        "hover:bg-hover focus-visible:bg-hover focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset",
                        !n.read && "bg-text/[.04]",
                      )}
                    >
                      <span className={cn("flex size-8 items-center justify-center rounded-md", k.className)}>
                        <k.icon size={15} aria-hidden />
                        <span className="sr-only">{k.label}</span>
                      </span>
                      <span className="flex min-w-0 flex-col gap-1">
                        <span className={cn("text-body leading-snug", n.read ? "text-muted" : "font-medium text-text")}>{n.title}</span>
                        <span className="truncate font-mono text-caption text-muted">{n.body}</span>
                        <time dateTime={n.createdAt} className="font-mono text-caption text-dim">
                          {when(n.createdAt)}
                        </time>
                      </span>
                      <span className="pt-1.5">
                        {!n.read && (
                          <span className="block size-2 rounded-full bg-text">
                            <span className="sr-only">Unread</span>
                          </span>
                        )}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          <footer className="flex items-center justify-between border-t border-glass-border px-4 py-2.5 text-body">
            <Link href="/history" onClick={() => close(false)} className="rounded-xs text-muted hover:text-text">
              View all activity
            </Link>
            <Link href="/settings?section=notifications" onClick={() => close(false)} className="flex items-center gap-1.5 rounded-xs text-muted hover:text-text">
              <Settings2 size={13} aria-hidden />
              Settings
            </Link>
          </footer>
        </div>
      )}
    </div>
  );
}
