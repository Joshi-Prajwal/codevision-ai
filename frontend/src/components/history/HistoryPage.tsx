"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronLeft, ChevronRight, CircleAlert, Download, FolderGit2, GitBranch, History, Search, X } from "lucide-react";
import { Badge, Button, EmptyState, ErrorState, FilterMenu, Kbd, Skeleton, SourceTag, toast } from "@/components/ui";
import { AddRepositoryModal } from "@/components/repos/AddRepositoryModal";
import { ExportMenu } from "@/components/reports/ExportMenu";
import { ComparePanel, TrendPanel } from "./TrendCompare";
import * as api from "@/services/api";
import { healthBand } from "@/lib/overview";
import { clockTime, localDay, localWithOffset, totalFindings } from "@/lib/format";
import type { HistoryEntry, HealthScore } from "@/lib/types";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";

const PAGE_SIZE = 6;
const DAY_MS = 86_400_000;
type Range = "7" | "30" | null; // null = all time
const RANGE_LABEL = { "7": "Last 7 days", "30": "Last 30 days" } as const;

const bandText: Record<HealthScore["band"], string> = {
  healthy: "text-success",
  fair: "text-sev-medium",
  "needs-work": "text-warning",
  "at-risk": "text-score-risk",
};
const bandBar: Record<HealthScore["band"], string> = {
  healthy: "bg-success",
  fair: "bg-sev-medium",
  "needs-work": "bg-warning",
  "at-risk": "bg-score-risk",
};

const TRIGGER_LABEL = { add: "Added", manual: "Scan", rescan: "Re-scan", update: "Update to latest" } as const;
const ENGINE_LABEL = { review: "Code Review", security: "Security" } as const;

/** What started a scan and how its code review ran (live history only). */
function ScanMeta({ entry }: { entry: HistoryEntry }) {
  if (!entry.trigger) return null;
  return (
    <span className="truncate text-caption text-dim" title={entry.mode ?? undefined}>
      {TRIGGER_LABEL[entry.trigger]}
      {entry.mode ? ` · ${entry.mode}` : ""}
      {entry.resolved ? ` · ${entry.resolved} resolved` : ""}
    </span>
  );
}

const duration = (sec: number | null) => (sec === null ? "—" : sec >= 60 ? `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s` : `${sec}s`);
const typing = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) || !!el.closest("[role=menu],dialog"));

/** Where a row leads: a finished review opens its Final report; a failed one its scan logs. */
const hrefOf = (e: HistoryEntry) => (e.status === "done" ? `/reports/${e.repoId}` : `/repo/${e.repoId}`);

function toCsv(rows: HistoryEntry[], sourceOf: (id: string) => string) {
  const cell = (v: string | number | null | undefined) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const header = ["repo", "source", "branch", "commit", "started_at_utc", "duration_sec", "findings_at_scan", "open_now", "critical", "high", "medium", "low", "fixes_approved", "health", "status", "error"];
  const lines = rows.map((e) =>
    [
      e.repoFullName,
      sourceOf(e.repoId),
      e.branch,
      e.commit,
      e.startedAt,
      e.durationSec,
      e.status === "done" ? totalFindings(e.counts) : "",
      e.status === "done" ? (e.openNow ?? "") : "",
      e.status === "done" ? e.counts.critical : "",
      e.status === "done" ? e.counts.high : "",
      e.status === "done" ? e.counts.medium : "",
      e.status === "done" ? e.counts.low : "",
      e.status === "done" ? e.fixesApproved : "",
      e.health ?? "",
      e.status,
      e.error ?? "",
    ]
      .map(cell)
      .join(","),
  );
  return [header.join(","), ...lines].join("\r\n");
}

export function HistoryPage({ initialRepo }: { initialRepo?: string }) {
  const router = useRouter();
  const repos = useApp((s) => s.repos);
  const queue = useApp((s) => s.queue);
  const rescan = useApp((s) => s.rescan);
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  // "Last N days" is measured from when the list was loaded.
  const [loadedAt, setLoadedAt] = useState(0);
  const load = (h: HistoryEntry[], at: number) => {
    setEntries(h);
    setLoadedAt(at);
    setError(false);
  };
  const [error, setError] = useState(false);
  const [query, setQuery] = useState("");
  const [repoId, setRepoId] = useState<string | null>(initialRepo ?? null);
  const [range, setRange] = useState<Range>("30");
  const [status, setStatus] = useState<HistoryEntry["status"] | null>(null);
  const [trigger, setTrigger] = useState<NonNullable<HistoryEntry["trigger"]> | null>(null);
  const [engine, setEngine] = useState<"review" | "security" | null>(null);
  const [page, setPage] = useState(0);
  const [addOpen, setAddOpen] = useState(false);
  const bodyRef = useRef<HTMLTableSectionElement>(null);
  const pendingFocus = useRef<number | null>(null);

  // Reload when a scan finishes or fails, so new reviews appear.
  const settled = queue.filter((j) => j.status === "done" || j.status === "failed").length;
  useEffect(() => {
    let live = true;
    api
      .listHistory()
      .then((h) => live && load(h, Date.now()))
      .catch(() => live && setError(true));
    return () => {
      live = false;
    };
  }, [settled]);

  // A topbar pick (?repo=) changes the filter while the page stays mounted.
  const [lastInitial, setLastInitial] = useState(initialRepo);
  if (initialRepo !== lastInitial) {
    setLastInitial(initialRepo);
    setRepoId(initialRepo ?? null);
    setPage(0);
  }

  const all = useMemo(() => entries ?? [], [entries]);
  const inLast = (e: HistoryEntry, days: number) => loadedAt - new Date(e.startedAt).getTime() <= days * DAY_MS;
  const last30 = all.filter((e) => inLast(e, 30));
  const q = query.trim().toLowerCase();
  const filtered = all.filter(
    (e) =>
      (!repoId || e.repoId === repoId) &&
      (!range || inLast(e, Number(range))) &&
      (!status || e.status === status) &&
      (!trigger || e.trigger === trigger) &&
      (!engine || (e.engines ?? ["review", "security"]).includes(engine)) &&
      (!q || `${e.repoFullName} ${e.branch} ${e.commit}`.toLowerCase().includes(q)),
  );
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const current = Math.min(page, pages - 1);
  const visible = filtered.slice(current * PAGE_SIZE, current * PAGE_SIZE + PAGE_SIZE);
  const historyRepos = repos.filter((r) => all.some((e) => e.repoId === r.id));
  const sourceOf = (id: string) => repos.find((r) => r.id === id)?.source ?? "own";

  const change = (fn: () => void) => {
    fn();
    setPage(0);
  };
  // Keep ?repo= in sync so a reload or shared link keeps the repo filter.
  const pickRepo = (id: string | null) =>
    change(() => {
      setRepoId(id);
      router.replace(id ? `/history?repo=${encodeURIComponent(id)}` : "/history", { scroll: false });
    });
  const clearFilters = () =>
    change(() => {
      setQuery("");
      pickRepo(null);
      setRange("30");
      setStatus(null);
      setTrigger(null);
      setEngine(null);
    });

  // ── Keyboard: J/K (or ↓/↑) move between rows, Enter opens (native on the row's link) ──
  const primaries = () => Array.from(bodyRef.current?.querySelectorAll<HTMLElement>("[data-primary]") ?? []);
  const move = (dir: 1 | -1) => {
    const list = primaries();
    const at = list.findIndex((el) => el === document.activeElement);
    const next = at < 0 ? (dir === 1 ? 0 : list.length - 1) : at + dir;
    if (next >= 0 && next < list.length) return list[next]?.focus();
    // Past the page edge: turn the page and focus its first/last row.
    const target = current + dir;
    if (target < 0 || target >= pages) return;
    pendingFocus.current = dir === 1 ? 0 : PAGE_SIZE - 1;
    setPage(target);
  };
  useEffect(() => {
    if (pendingFocus.current === null) return;
    const list = primaries();
    list[Math.min(pendingFocus.current, list.length - 1)]?.focus();
    pendingFocus.current = null;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || typing(e.target)) return;
      const k = e.key.toLowerCase();
      if (k === "j" || (k === "arrowdown" && bodyRef.current?.contains(document.activeElement))) {
        e.preventDefault();
        move(1);
      } else if (k === "k" || (k === "arrowup" && bodyRef.current?.contains(document.activeElement))) {
        e.preventDefault();
        move(-1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const exportCsv = () => {
    const url = URL.createObjectURL(new Blob([toCsv(filtered, sourceOf)], { type: "text/csv;charset=utf-8" }));
    Object.assign(document.createElement("a"), { href: url, download: `codevision-history-${new Date().toISOString().slice(0, 10)}.csv` }).click();
    URL.revokeObjectURL(url);
    toast(`Exported ${filtered.length} ${filtered.length === 1 ? "review" : "reviews"} as CSV`, { tone: "success" });
  };
  const retry = async (e: HistoryEntry) => {
    await rescan(e.repoId);
    toast(`Re-queued ${e.repoFullName}`, { description: "The scan runs again from a fresh clone.", tone: "success" });
  };

  const failed30 = last30.filter((e) => e.status === "failed").length;
  const running = queue.filter((j) => j.status !== "done" && j.status !== "failed" && j.status !== "cancelled").length;

  return (
    <div className="flex min-h-full flex-col gap-5 px-4 py-6 sm:px-10 sm:py-7">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-2">
          <h1 className="text-title-1 leading-tight font-semibold tracking-[-0.01em]">History</h1>
          {entries ? (
            <p className="flex flex-wrap items-center gap-x-2 text-body text-muted">
              <span>
                <span className="font-mono text-text">{last30.length}</span> reviews in the last 30 days
              </span>
              <span className="text-border" aria-hidden>·</span>
              <span className={failed30 ? "text-error" : undefined}>
                <span className="font-mono">{failed30}</span> failed
              </span>
              {running > 0 && (
                <>
                  <span className="text-border" aria-hidden>·</span>
                  <Link href="/home" className="rounded-xs hover:text-text hover:underline">
                    {running} in progress
                  </Link>
                </>
              )}
            </p>
          ) : (
            <Skeleton className="h-3.5 w-64" />
          )}
        </div>
        <Button variant="outline" icon={Download} disabled={!entries || filtered.length === 0} onClick={exportCsv} className="max-sm:w-full">
          Export CSV
        </Button>
      </header>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex h-8 w-full items-center gap-2 rounded-field border border-border bg-bg px-2.5 focus-within:border-focus sm:w-72">
          <Search size={14} className="shrink-0 text-dim" aria-hidden />
          <input
            value={query}
            onChange={(e) => change(() => setQuery(e.target.value))}
            placeholder="Search repo, branch or commit"
            aria-label="Search repo, branch or commit"
            className="min-w-0 flex-1 bg-transparent text-body outline-none placeholder:text-dim"
          />
          {query && (
            <button type="button" aria-label="Clear search" onClick={() => change(() => setQuery(""))} className="rounded-xs text-dim hover:text-text">
              <X size={13} aria-hidden />
            </button>
          )}
        </label>
        <FilterMenu
          label="Repo"
          value={repos.find((r) => r.id === repoId)?.fullName ?? null}
          onClear={() => pickRepo(null)}
          items={historyRepos.map((r) => ({ label: r.fullName, checked: repoId === r.id, onSelect: () => pickRepo(r.id) }))}
        />
        <FilterMenu
          label="Date"
          allLabel="All time"
          active={range !== "30"}
          value={range ? RANGE_LABEL[range] : null}
          onClear={() => change(() => setRange(null))}
          items={(["7", "30"] as const).map((r) => ({ label: RANGE_LABEL[r], checked: range === r, onSelect: () => change(() => setRange(r)) }))}
        />
        <FilterMenu
          label="Status"
          value={status === "done" ? "Done" : status === "failed" ? "Failed" : status === "cancelled" ? "Cancelled" : null}
          onClear={() => change(() => setStatus(null))}
          items={[
            { label: "Done", checked: status === "done", onSelect: () => change(() => setStatus("done")) },
            { label: "Failed", checked: status === "failed", onSelect: () => change(() => setStatus("failed")) },
            { label: "Cancelled", checked: status === "cancelled", onSelect: () => change(() => setStatus("cancelled")) },
          ]}
        />
        {LIVE && (
          <>
            <FilterMenu
              label="Started by"
              value={trigger ? TRIGGER_LABEL[trigger] : null}
              onClear={() => change(() => setTrigger(null))}
              items={(["add", "manual", "rescan"] as const).map((t) => ({ label: TRIGGER_LABEL[t], checked: trigger === t, onSelect: () => change(() => setTrigger(t)) }))}
            />
            <FilterMenu
              label="Engine"
              value={engine ? ENGINE_LABEL[engine] : null}
              onClear={() => change(() => setEngine(null))}
              items={(["review", "security"] as const).map((e) => ({ label: ENGINE_LABEL[e], checked: engine === e, onSelect: () => change(() => setEngine(e)) }))}
            />
          </>
        )}
        <span className="ml-auto text-callout text-dim max-sm:w-full">Sorted by date, newest first</span>
      </div>

      {entries && all.length > 0 && (
        repoId ? (
          <div className="grid gap-4 xl:grid-cols-2">
            <TrendPanel entries={all.filter((e) => e.repoId === repoId)} repoName={repos.find((r) => r.id === repoId)?.fullName ?? "this repository"} />
            <ComparePanel repoId={repoId} entries={all.filter((e) => e.repoId === repoId)} />
          </div>
        ) : (
          <p className="text-callout text-dim">Pick a repository above to see its severity trend and to compare two of its scans.</p>
        )
      )}

      {error ? (
        <ErrorState
          title="Couldn't load history"
          description="Check your connection and try again."
          onRetry={() => api.listHistory().then((h) => load(h, Date.now()), () => setError(true))}
          className="rounded-md border border-border bg-surface"
        />
      ) : (
        <section aria-labelledby="history-title" className="flex flex-col overflow-hidden rounded-md border border-border bg-surface">
          <h2 id="history-title" className="sr-only">
            Reviews
          </h2>
          <p className="sr-only" aria-live="polite">
            {entries ? `${filtered.length} ${filtered.length === 1 ? "review" : "reviews"} match` : "Loading reviews"}
          </p>

          {entries && all.length === 0 ? (
            <EmptyState
              icon={History}
              title="No reviews yet"
              description="Reviews appear here after each scan finishes."
              action={
                <Button variant="primary" icon={FolderGit2} onClick={() => setAddOpen(true)}>
                  Add a repository
                </Button>
              }
              className="py-14"
            />
          ) : entries && filtered.length === 0 ? (
            <EmptyState
              icon={Search}
              title="No reviews match your search"
              description={q ? `Nothing matches "${query.trim()}" with the current filters.` : "Try a wider date range or another filter."}
              action={
                <Button variant="outline" size="sm" onClick={clearFilters}>
                  Clear search and filters
                </Button>
              }
              className="py-14"
            />
          ) : (
            <>
              {/* Wide: table */}
              <div className="relative hidden overflow-x-auto md:block">
                <table className="w-full min-w-[1080px] border-collapse text-body">
                  <caption className="sr-only">Review history, sorted by date, newest first. J and K move between rows, Enter opens the review.</caption>
                  <thead>
                    <tr className="border-b border-border text-left text-caption tracking-[.06em] text-dim uppercase">
                      <th scope="col" className="h-10 pr-3 pl-4 font-medium">Repo</th>
                      <th scope="col" className="px-3 font-medium">Branch</th>
                      <th scope="col" className="px-3 font-medium">Commit</th>
                      <th scope="col" className="px-3 font-medium">Date</th>
                      <th scope="col" className="px-3 font-medium">Duration</th>
                      <th scope="col" className="px-3 text-right font-medium" title="Open findings when the scan finished; the number beside it is how many are open now">
                        Findings at scan
                      </th>
                      <th scope="col" className="px-3 text-right font-medium">Critical</th>
                      <th scope="col" className="px-3 text-right font-medium">Fixes appr.</th>
                      <th scope="col" className="px-3 font-medium">Health</th>
                      <th scope="col" className="px-3 font-medium">Status</th>
                      <th scope="col" className="pr-4 pl-3">
                        <span className="sr-only">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody ref={bodyRef} key={`${current}-${q}-${repoId}-${range}-${status}-${trigger}-${engine}`}>
                    {!entries
                      ? Array.from({ length: PAGE_SIZE }, (_, i) => (
                          <tr key={i} className="border-b border-border last:border-0">
                            <td colSpan={11} className="h-15 px-4">
                              <Skeleton className="h-3.5" />
                            </td>
                          </tr>
                        ))
                      : visible.map((e, i) => <Row key={e.id} entry={e} index={i} source={sourceOf(e.repoId)} onOpen={() => router.push(hrefOf(e))} onRetry={() => retry(e)} />)}
                  </tbody>
                </table>
              </div>

              {/* Narrow: stacked cards */}
              <ul className="flex flex-col divide-y divide-border md:hidden" aria-label="Reviews">
                {!entries
                  ? Array.from({ length: 3 }, (_, i) => (
                      <li key={i} className="p-4">
                        <Skeleton className="h-14" />
                      </li>
                    ))
                  : visible.map((e, i) => <Card key={e.id} entry={e} index={i} source={sourceOf(e.repoId)} onRetry={() => retry(e)} />)}
              </ul>

              {/* Footer: count, keyboard hints, pager */}
              <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-border px-4 py-2.5 text-callout text-muted">
                <span>
                  {entries ? (
                    <>
                      Showing <span className="font-mono text-text">{filtered.length ? current * PAGE_SIZE + 1 : 0}</span>–
                      <span className="font-mono text-text">{current * PAGE_SIZE + visible.length}</span> of{" "}
                      <span className="font-mono text-text">{filtered.length}</span>
                    </>
                  ) : (
                    "Loading…"
                  )}
                </span>
                <span className="ml-auto hidden items-center gap-1.5 text-dim md:flex" aria-hidden>
                  <Kbd>J</Kbd>
                  <Kbd>K</Kbd>
                  to move
                  <span className="mx-1 text-border">·</span>
                  <Kbd>Enter</Kbd>
                  to open
                </span>
                <nav aria-label="Pagination" className="flex items-center gap-1.5 max-md:ml-auto">
                  <button
                    type="button"
                    aria-label="Previous page"
                    disabled={current === 0}
                    onClick={() => setPage(current - 1)}
                    className="flex size-7 items-center justify-center rounded-sm border border-border text-muted transition-colors hover:bg-hover hover:text-text disabled:pointer-events-none disabled:opacity-40"
                  >
                    <ChevronLeft size={14} aria-hidden />
                  </button>
                  <span className="min-w-12 text-center font-mono text-caption text-dim" aria-current="page">
                    {current + 1} / {pages}
                  </span>
                  <button
                    type="button"
                    aria-label="Next page"
                    disabled={current >= pages - 1}
                    onClick={() => setPage(current + 1)}
                    className="flex size-7 items-center justify-center rounded-sm border border-border text-muted transition-colors hover:bg-hover hover:text-text disabled:pointer-events-none disabled:opacity-40"
                  >
                    <ChevronRight size={14} aria-hidden />
                  </button>
                </nav>
              </div>
            </>
          )}
        </section>
      )}

      <AddRepositoryModal open={addOpen} initialTab="github" onClose={() => setAddOpen(false)} onAdded={() => setAddOpen(false)} />
    </div>
  );
}

// ── Cells ────────────────────────────────────────────────────

function DateCell({ iso }: { iso: string }) {
  return (
    <time dateTime={iso} title={localWithOffset(iso)} className="font-mono text-callout whitespace-nowrap">
      {localDay(iso)} <span className="text-muted">{clockTime(iso)}</span>
    </time>
  );
}

function Health({ score }: { score: number | null | undefined }) {
  if (score === null || score === undefined)
    return (
      <span className="flex items-center gap-2.5">
        <span className="w-6 font-mono text-dim">—</span>
        <span className="h-1 w-18 rounded-full bg-hover" aria-hidden />
      </span>
    );
  const band = healthBand(score).band;
  return (
    <span className="flex items-center gap-2.5" aria-label={`Health ${score} of 100, ${healthBand(score).label}`}>
      <span className={cn("w-6 font-mono font-medium", bandText[band])}>{score}</span>
      <span className="h-1 w-18 overflow-hidden rounded-full bg-hover" aria-hidden>
        <span className={cn("block h-full rounded-full", bandBar[band])} style={{ width: `${score}%` }} />
      </span>
    </span>
  );
}

function StatusBadge({ status }: { status: HistoryEntry["status"] }) {
  return status === "done" ? (
    <Badge tone="success">
      <span className="size-1.5 rounded-full bg-success" aria-hidden />
      Done
    </Badge>
  ) : status === "failed" ? (
    <Badge tone="error">
      <span className="size-1.5 rounded-full bg-error" aria-hidden />
      Failed
    </Badge>
  ) : (
    <Badge>Cancelled</Badge>
  );
}

function RepoName({ entry, source }: { entry: HistoryEntry; source: "own" | "pasted" }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="truncate font-mono text-body font-medium" title={entry.repoFullName}>
        {entry.repoFullName}
      </span>
      <SourceTag source={source} />
    </span>
  );
}

function FailReason({ entry }: { entry: HistoryEntry }) {
  return (
    <span className="flex items-start gap-1.5 text-caption leading-snug text-error">
      <CircleAlert size={12} className="mt-px shrink-0" aria-hidden />
      <span>
        {entry.analysis === "Rules only" ? entry.error : `Scan stopped: ${entry.error ?? "unknown error"}`} ·{" "}
        <Link data-primary href={hrefOf(entry)} className="rounded-xs underline-offset-2 hover:underline">
          view logs
        </Link>
      </span>
    </span>
  );
}

function Row({ entry, index, source, onOpen, onRetry }: { entry: HistoryEntry; index: number; source: "own" | "pasted"; onOpen: () => void; onRetry: () => void }) {
  const failed = entry.status === "failed";
  const done = entry.status === "done";
  return (
    <tr
      onClick={onOpen}
      style={{ animationDelay: `${index * 35}ms` }}
      className={cn(
        "group animate-rise cursor-pointer border-b border-border transition-colors duration-120 last:border-0",
        "outline-focus hover:bg-hover has-[[data-primary]:focus-visible]:bg-hover has-[[data-primary]:focus-visible]:outline-2 has-[[data-primary]:focus-visible]:-outline-offset-2",
        failed && "bg-error/[.04]",
      )}
    >
      <td className="relative h-15 max-w-72 pr-3 pl-4">
        {/* Hover/focus marker */}
        <span
          className="absolute inset-y-0 left-0 w-0.5 bg-accent opacity-0 transition-opacity group-hover:opacity-100 group-has-[[data-primary]:focus-visible]:opacity-100"
          aria-hidden
        />
        <span className="flex flex-col gap-1">
          <RepoName entry={entry} source={source} />
          <ScanMeta entry={entry} />
          {failed && <FailReason entry={entry} />}
        </span>
      </td>
      <td className="max-w-40 px-3">
        <span className="flex items-center gap-1.5 font-mono text-callout text-muted">
          <GitBranch size={12} className="shrink-0" aria-hidden />
          <span className="truncate" title={entry.branch}>
            {entry.branch}
          </span>
        </span>
      </td>
      <td className="px-3 font-mono text-callout">{entry.commit}</td>
      <td className="px-3">
        <DateCell iso={entry.startedAt} />
      </td>
      <td className="px-3 font-mono text-callout whitespace-nowrap text-muted">{duration(entry.durationSec)}</td>
      <td className="px-3 text-right font-mono whitespace-nowrap">
        {done ? totalFindings(entry.counts) : <span className="text-dim">—</span>}
        {done && entry.openNow != null && <span className="ml-1.5 text-callout text-dim">· {entry.openNow} now</span>}
      </td>
      <td className={cn("px-3 text-right font-mono", done && entry.counts.critical > 0 ? "font-medium text-sev-critical" : "text-dim")}>
        {done ? entry.counts.critical : "—"}
      </td>
      <td className="px-3 text-right font-mono">{done ? entry.fixesApproved : <span className="text-dim">—</span>}</td>
      <td className="px-3">
        <Health score={entry.health} />
      </td>
      <td className="px-3">
        {entry.analysis === "Rules only" ? <Badge tone="warning">Rules only</Badge> : <StatusBadge status={entry.status} />}
      </td>
      <td className="pr-4 pl-3 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
        {failed ? (
          <button type="button" onClick={onRetry} className="inline-flex items-center gap-1 rounded-xs text-body text-muted hover:text-text">
            Retry
            <ChevronRight size={14} aria-hidden />
          </button>
        ) : (
          <>
          {done && <ExportMenu repoId={entry.repoId} scanId={entry.scanId} compact label={`Export findings of ${entry.repoFullName} at ${entry.commit}`} />}
          <Link
            data-primary
            href={hrefOf(entry)}
            className="inline-flex items-center gap-1 rounded-xs text-body text-dim outline-none transition-colors group-hover:text-link focus-visible:text-link"
          >
            <span className="opacity-0 transition-opacity group-hover:opacity-100 group-has-[[data-primary]:focus-visible]:opacity-100">Open review</span>
            <span className="sr-only">
              {" "}
              for {entry.repoFullName} at {entry.commit}
            </span>
            <ChevronRight size={14} aria-hidden />
          </Link>
          </>
        )}
      </td>
    </tr>
  );
}

function Card({ entry, index, source, onRetry }: { entry: HistoryEntry; index: number; source: "own" | "pasted"; onRetry: () => void }) {
  const done = entry.status === "done";
  return (
    <li style={{ animationDelay: `${index * 35}ms` }} className={cn("flex animate-rise flex-col gap-2.5 px-4 py-3.5", entry.status === "failed" && "bg-error/[.04]")}>
      <div className="flex items-start justify-between gap-3">
        <RepoName entry={entry} source={source} />
        {entry.analysis === "Rules only" ? <Badge tone="warning">Rules only</Badge> : <StatusBadge status={entry.status} />}
      </div>
      <ScanMeta entry={entry} />
      {entry.status === "failed" && <FailReason entry={entry} />}
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-callout text-muted">
        <span className="flex items-center gap-1">
          <GitBranch size={12} aria-hidden />
          {entry.branch}
        </span>
        <span>{entry.commit}</span>
        <DateCell iso={entry.startedAt} />
        <span>{duration(entry.durationSec)}</span>
      </p>
      <div className="flex items-center gap-4 text-callout">
        {done ? (
          <>
            <span className="text-muted">
              <span className="font-mono text-text">{totalFindings(entry.counts)}</span> findings at scan
              {entry.openNow != null && <span> · {entry.openNow} open now</span>}
            </span>
            <span className={entry.counts.critical ? "text-sev-critical" : "text-dim"}>
              <span className="font-mono">{entry.counts.critical}</span> critical
            </span>
            <span className="text-muted">
              <span className="font-mono text-text">{entry.fixesApproved}</span> fixes
            </span>
            <Health score={entry.health} />
          </>
        ) : null}
        <span className="ml-auto">
          {done ? (
            <Link href={hrefOf(entry)} className="inline-flex items-center gap-1 rounded-xs text-body text-link">
              Open review
              <ChevronRight size={14} aria-hidden />
            </Link>
          ) : (
            <button type="button" onClick={onRetry} className="inline-flex items-center gap-1 rounded-xs text-body text-muted hover:text-text">
              Retry
              <ChevronRight size={14} aria-hidden />
            </button>
          )}
        </span>
      </div>
    </li>
  );
}
