"use client";

import Link from "next/link";
import { Skeleton } from "@/components/ui";
import { clockTime, timeAgo } from "@/lib/format";
import type { ActivityItem, ActivityKind } from "@/lib/types";
import { cn } from "@/lib/cn";

const dot: Record<ActivityKind, string> = {
  scan_started: "bg-warning",
  fix_merged: "bg-success",
  fix_suggested: "bg-ai",
  review_completed: "bg-muted",
  repo_added: "bg-muted",
};

export function ActivityFeed({ items }: { items: ActivityItem[] | null }) {
  return (
    <section aria-labelledby="activity-title" className="flex min-w-0 flex-col gap-3">
      <div className="flex h-6 items-center justify-between">
        <h2 id="activity-title" className="text-body leading-none font-semibold">
          Recent activity
        </h2>
        <Link href="/history" className="rounded-xs text-callout font-medium text-muted transition-colors hover:text-text">
          View all
        </Link>
      </div>
      <div className="card rounded-lg border border-border py-1.5">
        {items === null ? (
          <div role="status" aria-busy="true" aria-label="Loading activity">
            {Array.from({ length: 5 }, (_, i) => (
              <div key={i} className="grid grid-cols-[44px_8px_minmax(0,1fr)] gap-2.5 px-4 py-2.5">
                <Skeleton className="mt-1 h-2.5 w-9" />
                <span />
                <div className="flex flex-col gap-2">
                  <Skeleton className="h-3 w-3/4" />
                  <Skeleton className="h-2.5 w-1/2" />
                </div>
              </div>
            ))}
          </div>
        ) : items.length === 0 ? (
          <p className="px-4 py-6 text-center text-callout text-muted">No activity yet.</p>
        ) : (
          <ol>
            {items.map((a, i) => (
              <li
                key={a.id}
                className={cn("grid grid-cols-[44px_8px_minmax(0,1fr)] items-start gap-2.5 px-4 py-2.5", i < 6 && "animate-rise")}
                style={i < 6 ? { animationDelay: `${i * 40}ms` } : undefined}
              >
                <time dateTime={a.at} title={timeAgo(a.at)} className="font-mono text-caption leading-4.5 text-dim">
                  {clockTime(a.at)}
                </time>
                <span className={cn("mt-1.5 size-1.5 rounded-full", dot[a.kind])} aria-hidden />
                <div className="flex min-w-0 flex-col gap-1">
                  <span className="text-body leading-4.5 font-medium">{a.title}</span>
                  <span className="font-mono text-caption leading-tight break-words text-muted">{a.detail}</span>
                </div>
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}
