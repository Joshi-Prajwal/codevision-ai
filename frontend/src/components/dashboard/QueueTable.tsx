"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ChevronRight, CircleStop, FileText, ListFilter, RotateCw, Trash2 } from "lucide-react";
import { IconButton, LanguageTag, ProgressBar, Skeleton, SourceTag, StatusPill, severityMeta, statusTone } from "@/components/ui";
import { presentSeverities, timeAgo, totalFindings } from "@/lib/format";
import { isActive } from "@/lib/queue";
import type { Repo, ScanJob } from "@/lib/types";
import { cn } from "@/lib/cn";

export interface QueueRow {
  job: ScanJob;
  repo: Repo;
}

type Filter = "all" | "running" | "done";
const filters: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "running", label: "Running" },
  { id: "done", label: "Done" },
];
const matches = (f: Filter, job: ScanJob) =>
  f === "all" || (f === "done" ? job.status === "done" : isActive(job) || job.status === "queued");

// Wide: 7-column grid. Narrow (container < 42rem): stacked cards via flex-wrap + order.
const COLS = "@2xl:grid @2xl:grid-cols-[minmax(0,2.6fr)_minmax(0,1fr)_100px_140px_100px_64px_124px] @2xl:gap-3";

function Findings({ job }: { job: ScanJob }) {
  if (job.status === "failed") {
    // A long reason must not spill over the next row: clamp it, and keep the full text on hover.
    return (
      <span className="line-clamp-3 font-mono text-caption leading-tight break-words text-error" title={job.error ?? "failed"}>
        {job.error ?? "failed"}
      </span>
    );
  }
  // Live: an engine that failed, stopped early or didn't run is said so here, never shown as "0 findings".
  const asked = job.engines ?? ["review", "security"];
  const issues = job.status === "done" ? ([["review", "code review", job.review], ["security", "security scan", job.security]] as const).filter(([e, , s]) => s && s.status !== "done" && asked.includes(e)) : [];
  const issueText = issues.map(([, name, s]) => `The ${name} ${s!.status === "partial" ? "stopped early" : s!.status === "skipped" ? "didn't run" : "failed"}${s!.message ? `: ${s!.message}` : "."}`).join(" ");
  if (!job.counts) {
    if (job.analysis === "Rules only") {
      // No engine ran: only the deterministic rules did. Never shown as a Code Review result, and never as clean.
      const n = job.rules?.findings ?? 0;
      return (
        <span className="line-clamp-2 text-caption leading-tight text-warning" title={`${issueText} The deterministic rules ran and found ${n}.`.trim()}>
          Rules only · {n} {n === 1 ? "hit" : "hits"}
        </span>
      );
    }
    if (issues.length > 0) {
      return (
        <span className="line-clamp-2 text-caption leading-tight text-warning" title={issueText}>
          Nothing analysed
        </span>
      );
    }
    return <span className="font-mono text-body text-dim" aria-label="No findings yet">—</span>;
  }
  const total = totalFindings(job.counts);
  const summary = presentSeverities(job.counts, 5)
    .map((s) => `${job.counts![s]} ${severityMeta[s].label.toLowerCase()}`)
    .join(", ");
  return (
    <span className="flex items-center gap-2">
      <span className="font-mono text-body font-medium">{total}</span>
      <span className="flex gap-0.75" aria-hidden>
        {presentSeverities(job.counts).map((s) => (
          <span key={s} className={cn("size-1.5 rounded-full", severityMeta[s].dot)} />
        ))}
      </span>
      <span className="sr-only">findings{summary && `: ${summary}`}</span>
      {job.security?.validated ? (
        <span className="font-mono text-caption text-error" title="Findings whose proof of concept ran in the sandbox">
          {job.security.validated} proven
        </span>
      ) : null}
      {issues.length > 0 && (
        <span className="text-caption text-warning" title={issueText}>
          partial
        </span>
      )}
    </span>
  );
}

/** Row controls. Re-scan and Remove act on the repository, so only its newest row shows them. */
export interface QueueActions {
  cancel: (job: ScanJob) => void;
  rescan: (repo: Repo) => void;
  remove: (repo: Repo) => void;
}

function Row({ row, index, onOpen, actions, latest }: { row: QueueRow; index: number; onOpen: (repo: Repo) => void; actions?: QueueActions; latest: boolean }) {
  const { job, repo } = row;
  const running = isActive(job);
  const finished = job.status === "done" || job.status === "failed" || job.status === "cancelled";
  return (
    <div
      role="row"
      onClick={() => onOpen(repo)}
      style={index < 6 ? { animationDelay: `${index * 40}ms` } : undefined}
      className={cn(
        index < 6 && "animate-rise",
        "flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-2 border-b border-hover px-4 py-3 transition-colors last:border-0 hover:bg-elevated",
        "@2xl:h-15 @2xl:py-0",
        COLS,
      )}
    >
      <div role="cell" className="order-1 flex min-w-0 flex-1 items-center gap-2 @2xl:order-none">
        <span className="truncate font-mono text-body font-medium" title={repo.fullName}>
          {repo.fullName}
        </span>
        <SourceTag source={repo.source} />
      </div>
      <span role="cell" className="order-4 truncate font-mono text-callout text-muted @2xl:order-none">
        {job.branch}
      </span>
      <span role="cell" className="order-4 min-w-0 @2xl:order-none">
        <LanguageTag language={repo.language} />
      </span>
      <div role="cell" className="order-3 flex w-full flex-col items-start gap-1.75 @2xl:order-none @2xl:w-auto">
        <StatusPill status={job.status} />
        {running && (
          <div className="flex w-full items-center gap-2">
            <ProgressBar value={job.progress} size={3} tone={statusTone(job.status)} label={`${repo.fullName} scan progress`} />
            <span className="w-7 shrink-0 font-mono text-caption leading-none text-dim">{Math.floor(job.progress)}%</span>
          </div>
        )}
      </div>
      <div role="cell" className="order-5 @2xl:order-none">
        <Findings job={job} />
      </div>
      <time role="cell" dateTime={job.queuedAt} className="order-4 font-mono text-callout text-dim @2xl:order-none">
        {timeAgo(job.queuedAt)}
      </time>
      <div role="cell" className="order-2 flex items-center justify-end gap-1 @2xl:order-none" onClick={(e) => e.stopPropagation()}>
        {actions && (running || job.status === "queued") && (
          <IconButton icon={CircleStop} label={`Cancel scan of ${repo.fullName}`} size="sm" tooltipSide="left" className="size-7" onClick={() => actions.cancel(job)} />
        )}
        {actions && latest && finished && (
          <IconButton icon={RotateCw} label={`Re-scan ${repo.fullName}`} size="sm" tooltipSide="left" className="size-7" onClick={() => actions.rescan(repo)} />
        )}
        {actions && latest && (
          <IconButton icon={Trash2} label={`Remove ${repo.fullName}`} size="sm" tooltipSide="left" className="size-7" onClick={() => actions.remove(repo)} />
        )}
        {/* Live scans have no report until the engines exist. */}
        {job.status === "done" && !LIVE && (
          <Link
            href={`/reports/${repo.id}`}
            aria-label={`View report for ${repo.fullName}`}
            title="View report"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-text"
          >
            <FileText size={14} aria-hidden />
          </Link>
        )}
        <IconButton icon={ChevronRight} label={`Open ${repo.fullName}`} size="sm" tooltipSide="left" className="size-7" onClick={() => onOpen(repo)} />
      </div>
    </div>
  );
}

export function QueueTable({
  rows,
  loading,
  source,
  onOpen,
  actions,
}: {
  rows: QueueRow[];
  loading: boolean;
  source?: string;
  onOpen: (repo: Repo) => void;
  actions?: QueueActions;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const newest = new Map(rows.map((r) => [r.repo.id, r.job.id])); // rows are oldest first
  // Loading that drags on (18c): after 10 seconds, point at GitHub's status page.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!loading) return;
    const t = setTimeout(() => setSlow(true), 10_000);
    return () => {
      clearTimeout(t);
      setSlow(false);
    };
  }, [loading]);
  const visible = rows.filter((r) => matches(filter, r.job));

  return (
    <section aria-labelledby="queue-title" className="@container flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <h2 id="queue-title" className="text-body leading-none font-semibold">
            Scan queue
          </h2>
          {loading ? (
            <span role="status" className="text-callout leading-none text-muted">
              Fetching scans from {source ?? "GitHub"}…
            </span>
          ) : (
            <span className="font-mono text-callout leading-none text-dim">{rows.length}</span>
          )}
        </div>
        <div role="group" aria-label="Filter queue" className="flex gap-1">
          {filters.map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={filter === f.id}
              onClick={() => setFilter(f.id)}
              className={cn(
                "rounded-sm px-2.5 py-1.5 text-callout leading-none font-medium transition-colors",
                filter === f.id ? "bg-hover text-text" : "text-muted hover:text-text",
              )}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      <div role="table" aria-label="Repository queue" aria-busy={loading || undefined} className="overflow-hidden rounded-md border border-border bg-surface">
        <div
          role="row"
          className={cn("hidden h-9 items-center border-b border-border px-4 text-caption font-medium tracking-[.04em] text-dim uppercase", COLS)}
        >
          {["Repo", "Branch", "Language", "Status", "Findings", "Added"].map((h) => (
            <span key={h} role="columnheader">
              {h}
            </span>
          ))}
          <span role="columnheader">
            <span className="sr-only">Open</span>
          </span>
        </div>

        {loading ? (
          <>
            {Array.from({ length: 5 }, (_, i) => (
              <div key={i} aria-hidden className={cn("flex flex-col gap-2 border-b border-hover px-4 py-3 @2xl:h-15 @2xl:items-center @2xl:py-0", COLS)}>
                <span className="flex items-center gap-2.5">
                  <Skeleton className="size-7 shrink-0 rounded-md" />
                  <span className="flex flex-1 flex-col gap-1.5">
                    <Skeleton className="h-3" style={{ width: `${70 - ((i * 13) % 25)}%` }} />
                    <Skeleton className="h-2.5" style={{ width: `${40 - ((i * 7) % 12)}%` }} />
                  </span>
                </span>
                <Skeleton className="h-3 w-20" />
                <Skeleton className="h-3 w-16" />
                <Skeleton className="h-1 w-full rounded-full" />
                <Skeleton className="h-3 w-10" />
                <Skeleton className="h-5 w-12 rounded-sm" />
              </div>
            ))}
            <p className={cn("flex h-10 items-center gap-1.5 px-4 text-callout text-muted transition-opacity duration-220", slow ? "opacity-100" : "opacity-0")} aria-hidden={!slow}>
              Taking longer than 10 seconds?
              <a href="https://www.githubstatus.com" target="_blank" rel="noopener noreferrer" tabIndex={slow ? 0 : -1} className="rounded-xs text-link hover:underline">
                Check GitHub status
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            </p>
          </>
        ) : visible.length === 0 ? (
          <div className="flex items-center justify-center gap-2 px-4 py-8 text-body text-muted">
            <ListFilter size={15} aria-hidden />
            {filter === "running" ? "Nothing running right now." : "No completed scans yet."}
          </div>
        ) : (
          visible.map((row, i) => <Row key={row.job.id} row={row} index={i} onOpen={onOpen} actions={actions} latest={newest.get(row.repo.id) === row.job.id} />)
        )}
      </div>
    </section>
  );
}
