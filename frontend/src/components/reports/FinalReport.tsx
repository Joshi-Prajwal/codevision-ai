"use client";

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  CalendarDays,
  CircleAlert,
  CircleCheck,
  CircleX,
  Clock,
  Download,
  FileClock,
  GitBranch,
  GitCommitHorizontal,
  Link2,
  RotateCw,
  Search,
} from "lucide-react";
import {
  Button,
  CountUp,
  EmptyState,
  ErrorState,
  EvidenceBadge,
  ConfirmedByRuleBadge,
  LogoMark,
  ProgressBar,
  SeverityBadge,
  Skeleton,
  StatusPill,
  severityMeta,
  statusTone,
  toast,
} from "@/components/ui";
import * as api from "@/services/api";
import { formatCount, localDateTime } from "@/lib/format";
import { isActive } from "@/lib/queue";
import { categoryOf, scoreTone } from "@/lib/security";
import type { FinalReportData, ReportFix, ReportRow, ReportStatus, Severity, SnippetLine } from "@/lib/types";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";
import { useWorkspace } from "@/store/workspace";

const SEVS: Severity[] = ["critical", "high", "medium", "low", "info"];
const SHORT: Record<Severity, string> = { critical: "C", high: "H", medium: "M", low: "L", info: "I" };
const STATUS: Record<ReportStatus, { label: string; dot: string; text: string }> = {
  "fix-approved": { label: "Fix approved", dot: "bg-success", text: "text-success" },
  "fix-pending": { label: "Fix pending", dot: "bg-warning", text: "text-warning" },
  fixed: { label: "Fixed", dot: "bg-success", text: "text-muted" },
  open: { label: "Open", dot: "bg-muted", text: "text-text" },
  dismissed: { label: "Dismissed", dot: "bg-dim", text: "text-dim" },
};


const duration = (sec: number) => (sec >= 60 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${sec}s`);
const rise = (i: number): CSSProperties => ({ animationDelay: `${i * 60}ms` });

export function FinalReport({ repoId, autoPrint }: { repoId: string; autoPrint?: boolean }) {
  const router = useRouter();
  const repo = useApp((s) => s.repos.find((r) => r.id === repoId));
  const reposStatus = useApp((s) => s.reposStatus);
  const job = useApp((s) => s.queue.findLast((j) => j.repoId === repoId));
  const setActiveRepo = useApp((s) => s.setActiveRepo);
  const rescan = useApp((s) => s.rescan);
  const [report, setReport] = useState<FinalReportData | null>(null);
  const [error, setError] = useState(false);
  const [errorText, setErrorText] = useState("");

  // Ready once the latest scan finished (repos never scanned in this session use their last result).
  const phase = !job || job.status === "done" ? "ready" : job.status === "failed" ? "failed" : job.status === "cancelled" ? "cancelled" : "scanning";

  useEffect(() => {
    if (repo) setActiveRepo(repo.id);
  }, [repo, setActiveRepo]);

  useEffect(() => {
    if (!repo || phase !== "ready") return;
    let live = true;
    api
      .getFinalReport(repoId)
      .then((r) => live && (setReport(r), setError(false)))
      .catch((e: unknown) => live && (setError(true), setErrorText(LIVE && e instanceof Error ? e.message : "")));
    return () => {
      live = false;
    };
  }, [repoId, repo, phase]);

  const data = report?.repo.id === repoId && phase === "ready" ? report : null;

  // "Export report as PDF" from the palette lands here with ?print=1: print once it's ready.
  const printed = useRef(false);
  useEffect(() => {
    if (!autoPrint || !data || printed.current) return;
    printed.current = true;
    // Let charts settle, print, then drop ?print=1 so a reload doesn't print again.
    setTimeout(() => {
      window.print();
      router.replace(`/reports/${repoId}`, { scroll: false });
    }, 400);
  }, [autoPrint, data, repoId, router]);

  // Strings for the printed page's repeating header/footer (@page report in globals.css).
  useEffect(() => {
    if (!data) return;
    const root = document.documentElement.style;
    root.setProperty("--report-meta", JSON.stringify(`${data.branch} · ${data.commit} · ${localDateTime(data.scannedAt)} · ${duration(data.durationSec)}`));
    root.setProperty("--report-id", JSON.stringify(`${data.id} · ${data.commit}`));
    return () => {
      root.removeProperty("--report-meta");
      root.removeProperty("--report-id");
    };
  }, [data]);

  if (!repo) {
    if (reposStatus === "ready")
      return (
        <div className="p-10">
          <ErrorState title="Repository not found" description="It may have been removed from CodeVision." />
          <div className="flex justify-center">
            <Link href="/home" className="rounded-xs text-body text-link hover:underline">
              Back to dashboard
            </Link>
          </div>
        </div>
      );
    return <ReportSkeleton />;
  }

  if (phase !== "ready") {
    return (
      <div className="px-4 py-6 sm:px-10 sm:py-7">
        {phase === "failed" ? (
          <ErrorState
            title="No report — the scan failed"
            description={`The last scan of ${repo.fullName} stopped: ${job?.error ?? "unknown error"}. Nothing was changed.`}
            onRetry={() => rescan(repo.id)}
            className="rounded-md border border-border bg-surface"
          />
        ) : phase === "cancelled" ? (
          <EmptyState
            icon={RotateCw}
            title="No report — the scan was cancelled"
            description="Run the scan again to generate a final report."
            action={
              <Button variant="primary" icon={RotateCw} onClick={() => rescan(repo.id)}>
                Scan again
              </Button>
            }
            className="rounded-md border border-dashed border-border-strong"
          />
        ) : (
          <section role="status" className="mx-auto flex max-w-lg animate-rise flex-col items-center gap-4 rounded-md border border-border bg-surface px-8 py-10 text-center">
            <span className="flex size-10 items-center justify-center rounded-field border border-border bg-elevated text-muted">
              <FileClock size={20} aria-hidden />
            </span>
            <div className="flex flex-col gap-1.5">
              <h1 className="text-title-3 font-semibold">Report not ready yet</h1>
              <p className="text-body text-muted">
                <span className="font-mono text-text">{repo.fullName}</span> is still being scanned. The final report is generated when the scan and sandbox validation finish.
              </p>
            </div>
            {job && (
              <div className="flex w-full max-w-xs flex-col items-center gap-2">
                <StatusPill status={job.status} />
                {isActive(job) && <ProgressBar value={job.progress} size={3} tone={statusTone(job.status)} label="Scan progress" />}
                <span className="font-mono text-caption text-dim">
                  {job.status === "queued" ? "waiting in queue" : `${Math.floor(job.progress)}% complete`}
                </span>
              </div>
            )}
            <Link href={`/repo/${repo.id}`} className="rounded-xs text-body text-link hover:underline">
              View scan progress
            </Link>
          </section>
        )}
      </div>
    );
  }

  if (error)
    return (
      <div className="px-4 py-6 sm:px-10">
        <ErrorState
          title={errorText ? "Reports aren't available yet" : "Couldn't generate the report"}
          description={errorText || "Check your connection and try again."}
          onRetry={() => api.getFinalReport(repoId).then((r) => (setReport(r), setError(false)), () => setError(true))}
          className="rounded-md border border-border bg-surface"
        />
      </div>
    );
  if (!data) return <ReportSkeleton />;

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      toast("Report link copied", { tone: "success" });
    } catch {
      toast("Couldn't copy the link", { description: window.location.href, tone: "error" });
    }
  };

  return (
    <div className="px-4 py-6 sm:px-8 sm:py-7 print:p-0">
      <article
        aria-labelledby="report-title"
        className="final-report mx-auto flex max-w-[1200px] flex-col rounded-lg border border-border bg-surface print:max-w-none print:rounded-none print:border-0 print:bg-transparent"
      >
        {/* Header */}
        <header className="flex flex-wrap items-start justify-between gap-5 border-b border-border px-5 pt-7 pb-6 sm:px-10 print:px-0 print:pt-0 print:pb-4">
          <div className="flex min-w-0 flex-col gap-3">
            <p className="flex items-center gap-2 font-mono text-caption tracking-[.1em] text-dim uppercase">
              <LogoMark size={16} />
              <span className="print:hidden">Final report</span>
              <span className="hidden print:inline">CodeVision.ai · Final report</span>
            </p>
            <h1 id="report-title" className="font-mono text-large-title leading-tight font-semibold tracking-[-0.01em] break-all sm:text-large-title print:text-title-1">
              {data.repo.fullName}
            </h1>
            <ul className="flex flex-wrap items-center gap-x-5 gap-y-1.5 font-mono text-callout text-muted" aria-label="Scan details">
              <li className="flex items-center gap-1.5">
                <GitBranch size={13} aria-hidden />
                <span className="sr-only">Branch</span>
                {data.branch}
              </li>
              <li className="flex items-center gap-1.5">
                <GitCommitHorizontal size={13} aria-hidden />
                <span className="sr-only">Commit</span>
                {data.commit}
              </li>
              <li className="flex items-center gap-1.5">
                <CalendarDays size={13} aria-hidden />
                <span className="sr-only">Scanned</span>
                <time dateTime={data.scannedAt}>{localDateTime(data.scannedAt)}</time>
              </li>
              <li className="flex items-center gap-1.5">
                <Clock size={13} aria-hidden />
                <span className="sr-only">Duration</span>
                {duration(data.durationSec)}
              </li>
              <li className="text-dim">
                {formatCount(data.filesScanned)} files · {formatCount(data.loc)} LOC
              </li>
            </ul>
          </div>
          <div className="flex shrink-0 gap-2.5 max-sm:w-full print:hidden">
            <Button variant="outline" icon={Link2} onClick={copyLink} className="max-sm:flex-1">
              Copy link
            </Button>
            <Button variant="primary" icon={Download} onClick={() => window.print()} className="max-sm:flex-1">
              Export PDF
            </Button>
          </div>
        </header>

        <div className="flex flex-col gap-9 px-5 py-8 sm:px-10 print:gap-6 print:px-0 print:py-5">
          <SummaryTiles data={data} />
          <Charts rows={data.rows} />
          <FindingsTable rows={data.rows} onOpen={(r) => openInWorkspace(r)} />
          <ApprovedFixes fixes={data.approvedFixes} />
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 border-t border-border px-5 py-4 font-mono text-caption text-dim sm:px-10 print:px-0">
          <span>
            CodeVision.ai · report {data.id} · engines {data.engines.map((e) => `${e.name} ${e.version}`).join(", ")}
          </span>
          <span>
            Generated <time dateTime={data.generatedAt}>{localDateTime(data.generatedAt)}</time>
          </span>
        </footer>
      </article>
    </div>
  );

  function openInWorkspace(r: ReportRow) {
    setActiveRepo(r.finding.repoId);
    void useWorkspace.getState().openFile(r.finding.repoId, r.finding.filePath);
    if (r.finding.status === "open") useWorkspace.setState({ selectedFindingId: r.finding.id, aiTab: "findings" });
    useApp.getState().setPanel("ai", true);
    router.push("/workspace");
  }
}

// ── Summary ──────────────────────────────────────────────────

function Tile({ label, children, index }: { label: string; children: React.ReactNode; index: number }) {
  return (
    <section
      aria-label={label}
      style={rise(index)}
      className="flex min-w-0 animate-rise flex-col gap-2.5 rounded-md border border-border bg-bg p-4.5 print:rounded-none print:border-0 print:border-r print:bg-transparent print:p-3.5 print:last:border-r-0"
    >
      <h2 className="text-callout font-medium text-muted">{label}</h2>
      {children}
    </section>
  );
}

function SummaryTiles({ data }: { data: FinalReportData }) {
  const counts = SEVS.map((s) => [s, data.rows.filter((r) => r.finding.severity === s).length] as const).filter(([, n]) => n > 0);
  const { approved, pending } = data.fixes;
  const openCriticals = data.rows.filter((r) => r.finding.severity === "critical" && (r.status === "open" || r.status === "fix-pending")).length;
  const v = data.validation;
  const vMeta = {
    passed: { label: "Passed", icon: CircleCheck, className: "text-success" },
    partial: { label: "Partial", icon: CircleAlert, className: "text-warning" },
    failed: { label: "Failed", icon: CircleX, className: "text-error" },
    "not-run": { label: "Not run", icon: CircleAlert, className: "text-muted" },
  }[v.status];
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4 print:grid-cols-4 print:gap-0 print:rounded-md print:border print:border-border">
      <Tile label="Health score" index={0}>
        <p className="flex items-baseline gap-1.5">
          <CountUp value={data.health.score} className="text-large-title font-medium" />
          <span className="font-mono text-body text-dim">/100</span>
          <span className={cn("ml-1 font-mono text-body font-semibold", scoreTone(data.health.score))}>{data.health.grade}</span>
        </p>
        <p className={cn("font-mono text-callout", data.health.after > data.health.score ? "text-success" : "text-dim")}>
          → {data.health.after} after approved fixes
          {/* The health score caps at 59 while any critical is open (lib/overview.ts). */}
          {data.health.after === data.health.score && openCriticals > 0 && (
            <span className="block pt-0.5 font-sans">
              capped while {openCriticals} critical {openCriticals === 1 ? "finding is" : "findings are"} open
            </span>
          )}
        </p>
      </Tile>
      <Tile label="Total findings" index={1}>
        <CountUp value={data.rows.length} className="text-large-title font-medium" />
        <p className="flex flex-wrap gap-x-2.5 font-mono text-callout">
          <span className="sr-only">{counts.map(([s, n]) => `${n} ${s}`).join(", ")}</span>
          {counts.map(([s, n]) => (
            <span key={s} className={severityMeta[s].text} aria-hidden>
              {n} {SHORT[s]}
            </span>
          ))}
        </p>
      </Tile>
      <Tile label="Fixes" index={2}>
        <p className="flex items-baseline gap-3">
          <span className="flex items-baseline gap-1.5">
            <CountUp value={approved} className="text-large-title font-medium text-success" />
            <span className="text-body text-muted">approved</span>
          </span>
          <span className="flex items-baseline gap-1.5">
            <CountUp value={pending} className="text-title-1 font-medium" />
            <span className="text-body text-muted">pending</span>
          </span>
        </p>
        {approved + pending > 0 && (
          <span className="flex h-1 gap-0.5 overflow-hidden rounded-full print:hidden" aria-hidden>
            <span className="rounded-full bg-success" style={{ flex: approved }} />
            <span className="rounded-full bg-border-strong" style={{ flex: pending }} />
          </span>
        )}
      </Tile>
      <Tile label="Validation" index={3}>
        <p className={cn("flex items-center gap-2 text-title-2 font-semibold", vMeta.className)}>
          <vMeta.icon size={18} aria-hidden />
          {vMeta.label}
        </p>
        <p className="font-mono text-callout leading-relaxed text-dim">
          {v.exploitsConfirmed}/{v.exploitsRun} exploits confirmed · {v.retested}/{v.approved} fixes re-tested
        </p>
      </Tile>
    </div>
  );
}

// ── Charts ───────────────────────────────────────────────────

/** A bar split by severity; `max` is the largest row so bars compare across rows. */
function SeverityBar({ rows, max }: { rows: ReportRow[]; max: number }) {
  return (
    <span className="flex h-2 gap-px overflow-hidden rounded-full bg-hover" aria-hidden>
      {SEVS.map((s) => {
        const n = rows.filter((r) => r.finding.severity === s).length;
        return n ? <span key={s} className={cn("h-full origin-left animate-grow", severityMeta[s].dot)} style={{ width: `${(n / max) * 100}%` }} /> : null;
      })}
    </span>
  );
}

function BarList({ items }: { items: { label: string; rows: ReportRow[]; mono?: boolean }[] }) {
  const max = Math.max(1, ...items.map((i) => i.rows.length));
  return (
    <ul className="flex flex-col gap-2.5">
      {items.map((i) => (
        <li key={i.label} className="grid grid-cols-[minmax(0,110px)_minmax(0,1fr)_24px] items-center gap-3 text-callout">
          <span className={cn("truncate text-muted", i.mono && "font-mono")}>{i.label}</span>
          <SeverityBar rows={i.rows} max={max} />
          <span className="text-right font-mono text-text">{i.rows.length}</span>
          <span className="sr-only">
            {i.label}: {SEVS.map((s) => [s, i.rows.filter((r) => r.finding.severity === s).length] as const).filter(([, n]) => n).map(([s, n]) => `${n} ${s}`).join(", ")}
          </span>
        </li>
      ))}
    </ul>
  );
}

const R = 46;
const CIRC = 2 * Math.PI * R;

function Donut({ rows }: { rows: ReportRow[] }) {
  const total = rows.length;
  const gap = total > 1 ? 3 : 0;
  const counts = SEVS.map((s) => [s, rows.filter((r) => r.finding.severity === s).length] as const).filter(([, n]) => n > 0);
  // Each arc starts where the previous severities end.
  const segments = counts.map(([s, n], i) => ({
    s,
    len: Math.max(0, (n / total) * CIRC - gap),
    start: (counts.slice(0, i).reduce((sum, [, c]) => sum + c, 0) / total) * CIRC,
  }));
  return (
    <div className="relative size-32 shrink-0 print:hidden">
      <svg viewBox="0 0 112 112" className="size-full -rotate-90" aria-hidden>
        <circle cx="56" cy="56" r={R} fill="none" stroke="var(--hover)" strokeWidth="10" />
        <g className="ring-in">
          {segments.map(({ s, len, start }) => (
            <circle
              key={s}
              cx="56"
              cy="56"
              r={R}
              fill="none"
              strokeWidth="10"
              className={severityMeta[s].text}
              stroke="currentColor"
              strokeDashoffset={-start}
              style={{ strokeDasharray: `${len} ${CIRC}` }}
            />
          ))}
        </g>
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <CountUp value={total} className="text-large-title font-medium" />
        <span className="text-caption text-dim">findings</span>
      </div>
    </div>
  );
}

function Panel({ id, title, children, index }: { id: string; title: string; children: React.ReactNode; index: number }) {
  return (
    <section
      aria-labelledby={id}
      style={rise(index + 4)}
      className="flex min-w-0 animate-rise flex-col gap-4 rounded-md border border-border bg-bg p-5 print:break-inside-avoid print:rounded-none print:border-0 print:bg-transparent print:p-0"
    >
      <h2 id={id} className="text-body font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Charts({ rows }: { rows: ReportRow[] }) {
  const bySeverity = SEVS.map((s) => ({ label: severityMeta[s].label, severity: s, rows: rows.filter((r) => r.finding.severity === s) })).filter((x) => x.rows.length);
  const byEngine = [
    { label: "Code Review", rows: rows.filter((r) => r.finding.engine === "review") },
    { label: "Security", rows: rows.filter((r) => r.finding.engine === "security") },
  ];
  const tools = [...new Set(rows.map((r) => r.tool))].map((t) => [t, rows.filter((r) => r.tool === t).length] as const).sort((a, b) => b[1] - a[1]);
  const byCategory = [...new Set(rows.map((r) => categoryOf(r.finding)))]
    .map((c) => ({ label: c, rows: rows.filter((r) => categoryOf(r.finding) === c) }))
    .sort((a, b) => b.rows.length - a.rows.length || a.label.localeCompare(b.label))
    .slice(0, 6);

  return (
    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-[minmax(0,0.9fr)_minmax(0,1fr)_minmax(0,1fr)] print:grid-cols-3 print:gap-6">
      <Panel id="chart-severity" title="Severity distribution" index={0}>
        <div className="flex items-center gap-6 print:hidden">
          <Donut rows={rows} />
          <ul className="flex min-w-0 flex-1 flex-col gap-2" aria-label="Findings by severity">
            {bySeverity.map((s) => (
              <li key={s.label} className="flex items-center gap-2 text-body text-muted">
                <span className={cn("size-2 rounded-full", severityMeta[s.severity].dot)} aria-hidden />
                {s.label}
                <span className="ml-auto font-mono text-text">{s.rows.length}</span>
              </li>
            ))}
          </ul>
        </div>
        {/* Print: bars read better on paper than a ring. */}
        <div className="hidden print:block">
          <BarList items={bySeverity} />
        </div>
      </Panel>
      <Panel id="chart-engine" title="By engine" index={1}>
        <BarList items={byEngine} />
        <p className="font-mono text-caption leading-relaxed text-dim">
          {tools.map(([t, n]) => `${t} ${n}`).join(" · ")}
        </p>
      </Panel>
      <Panel id="chart-category" title="By category" index={2}>
        <BarList items={byCategory} />
      </Panel>
    </div>
  );
}

// ── All findings ─────────────────────────────────────────────

function StatusLabel({ status }: { status: ReportStatus }) {
  const m = STATUS[status];
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-callout whitespace-nowrap", m.text)}>
      <span className={cn("size-1.5 rounded-full", m.dot)} aria-hidden />
      {m.label}
    </span>
  );
}

function FindingsTable({ rows, onOpen }: { rows: ReportRow[]; onOpen: (r: ReportRow) => void }) {
  const [severity, setSeverity] = useState<Severity | "all">("all");
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const visible = useMemo(
    () =>
      rows.filter(
        (r) =>
          (severity === "all" || r.finding.severity === severity) &&
          (!q || `${r.ref} ${r.finding.title} ${r.finding.filePath} ${r.tool} ${r.finding.cwe ?? ""} ${STATUS[r.status].label}`.toLowerCase().includes(q)),
      ),
    [rows, severity, q],
  );
  const present = SEVS.filter((s) => rows.some((r) => r.finding.severity === s));
  const location = (r: ReportRow) => (
    <>
      {r.finding.filePath}
      {r.line && <span className="text-dim">:{r.line}</span>}
    </>
  );

  return (
    <section aria-labelledby="all-findings" style={rise(7)} className="flex animate-rise flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 id="all-findings" className="text-title-3 font-semibold">
          All findings
        </h2>
        <div role="radiogroup" aria-label="Filter by severity" className="flex flex-wrap gap-1 print:hidden">
          {(["all", ...present] as const).map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={severity === s}
              onClick={() => setSeverity(s)}
              className={cn(
                "flex h-7 items-center gap-1.5 rounded-sm px-2 text-callout transition-colors",
                severity === s ? "bg-active text-text" : "text-muted hover:bg-hover hover:text-text",
              )}
            >
              {s !== "all" && <span className={cn("size-1.75 rounded-full", severityMeta[s].dot)} aria-hidden />}
              {s === "all" ? "All" : severityMeta[s].label}
              <span className="font-mono text-caption text-muted">{s === "all" ? rows.length : rows.filter((r) => r.finding.severity === s).length}</span>
            </button>
          ))}
        </div>
        <label className="flex h-7 w-full items-center gap-2 rounded-sm border border-border bg-bg px-2.5 focus-within:border-focus sm:w-56 print:hidden">
          <Search size={13} className="shrink-0 text-dim" aria-hidden />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter findings…"
            aria-label="Filter findings"
            className="min-w-0 flex-1 bg-transparent text-callout outline-none placeholder:text-dim"
          />
        </label>
        <span className="ml-auto text-callout text-dim" aria-live="polite">
          {visible.length === rows.length ? "Sorted by severity" : `${visible.length} of ${rows.length} · sorted by severity`}
        </span>
      </div>

      {visible.length === 0 ? (
        <EmptyState icon={Search} title={rows.length ? "No findings match" : "No findings in this scan"} className="rounded-md border border-border py-8" />
      ) : (
        <>
          <div className="hidden overflow-x-auto rounded-md border border-border md:block print:block print:overflow-visible print:rounded-none print:border-0">
            <table className="w-full border-collapse text-body print:text-[9pt]">
              <caption className="sr-only">All findings in this scan, sorted by severity</caption>
              <thead className="bg-bg print:bg-transparent">
                <tr className="border-b border-border text-left text-caption tracking-[.06em] text-dim uppercase print:border-text">
                  <th scope="col" className="h-9 w-14 pr-2 pl-4 font-medium print:pl-0">ID</th>
                  <th scope="col" className="px-3 font-medium">Finding</th>
                  <th scope="col" className="px-3 font-medium">Severity</th>
                  <th scope="col" className="px-3 font-medium">Location</th>
                  <th scope="col" className="px-3 font-medium print:hidden">Engine</th>
                  <th scope="col" className="px-3 font-medium print:hidden">Evidence</th>
                  <th scope="col" className="pr-4 pl-3 font-medium print:pr-0">Status</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((r) => (
                  <tr key={r.ref} onClick={() => onOpen(r)} className="cursor-pointer border-b border-border transition-colors last:border-0 hover:bg-hover print:break-inside-avoid">
                    <td className="h-10.5 pr-2 pl-4 font-mono text-callout text-dim print:h-7 print:pl-0">{r.ref}</td>
                    <td className="px-3">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpen(r);
                        }}
                        className="rounded-xs text-left font-medium hover:text-link print:font-normal"
                      >
                        {r.finding.title}
                        <span className="sr-only"> — open in workspace</span>
                      </button>
                    </td>
                    <td className="px-3">
                      <span className="print:hidden">
                        <SeverityBadge severity={r.finding.severity} />
                      </span>
                      <span className="hidden items-center gap-1.5 print:inline-flex">
                        <span className={cn("size-1.5 rounded-full", severityMeta[r.finding.severity].dot)} aria-hidden />
                        {severityMeta[r.finding.severity].label}
                      </span>
                    </td>
                    <td className="max-w-72 truncate px-3 font-mono text-callout print:max-w-none">{location(r)}</td>
                    <td className="px-3 font-mono text-callout text-muted print:hidden">{r.tool}</td>
                    <td className="px-3 print:hidden">
                      <span className="flex items-center gap-1.5">
                        <EvidenceBadge evidence={r.finding.evidence} />
                        {!!r.finding.corroboratedBy?.length && <ConfirmedByRuleBadge rules={r.finding.corroboratedBy} />}
                      </span>
                    </td>
                    <td className="pr-4 pl-3 print:pr-0">
                      <StatusLabel status={r.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <ul className="flex flex-col divide-y divide-border rounded-md border border-border md:hidden print:hidden" aria-label="All findings">
            {visible.map((r) => (
              <li key={r.ref} className="flex flex-col gap-2 px-4 py-3">
                <div className="flex items-start gap-2.5">
                  <span className="pt-0.5 font-mono text-callout text-dim">{r.ref}</span>
                  <button type="button" onClick={() => onOpen(r)} className="flex-1 rounded-xs text-left text-body font-medium hover:text-link">
                    {r.finding.title}
                  </button>
                  <SeverityBadge severity={r.finding.severity} className="shrink-0" />
                </div>
                <span className="truncate pl-9 font-mono text-callout">{location(r)}</span>
                <span className="flex flex-wrap items-center gap-2.5 pl-9">
                  <span className="font-mono text-callout text-muted">{r.tool}</span>
                  <EvidenceBadge evidence={r.finding.evidence} />
                  {!!r.finding.corroboratedBy?.length && <ConfirmedByRuleBadge rules={r.finding.corroboratedBy} />}
                  <span className="ml-auto">
                    <StatusLabel status={r.status} />
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

// ── Approved fixes ───────────────────────────────────────────

const INITIAL_FIXES = 2;

function ApprovedFixes({ fixes }: { fixes: ReportFix[] }) {
  const [all, setAll] = useState(false);
  const retested = fixes.filter((f) => f.retest?.status === "passed").length;
  const shown = all ? fixes : fixes.slice(0, INITIAL_FIXES);
  return (
    <section aria-labelledby="approved-fixes" style={rise(8)} className="flex animate-rise flex-col gap-3 print:break-before-page">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id="approved-fixes" className="text-title-3 font-semibold">
          Approved fixes <span className="font-mono text-body font-normal text-dim">{fixes.length}</span>
        </h2>
        {fixes.length > 0 && (
          <p className="ml-auto text-callout text-dim">
            <span className="print:hidden">
              Showing {shown.length} of {fixes.length} ·{" "}
            </span>
            {retested === fixes.length ? "all re-tested in sandbox" : `${retested} of ${fixes.length} re-tested in sandbox`}
          </p>
        )}
      </div>
      {fixes.length === 0 ? (
        <EmptyState icon={CircleCheck} title="No fixes approved yet" description="Approved fixes appear here with their before/after diff and sandbox re-test." className="rounded-md border border-dashed border-border-strong py-8" />
      ) : (
        <>
          {fixes.map((f, i) => (
            <FixCard key={f.findingId} fix={f} hidden={i >= shown.length} />
          ))}
          {fixes.length > INITIAL_FIXES && (
            <Button variant="ghost" size="sm" onClick={() => setAll((v) => !v)} className="self-start print:hidden" aria-expanded={all}>
              {all ? "Show fewer" : `Show all ${fixes.length} fixes`}
            </Button>
          )}
        </>
      )}
    </section>
  );
}

function Code({ label, lines, sign }: { label: string; lines: SnippetLine[]; sign: "-" | "+" }) {
  const tint = sign === "-" ? "bg-error/10 print:bg-error/8" : "bg-success/10 print:bg-success/8";
  return (
    <div className="min-w-0">
      <p className="px-3.5 pt-2.5 pb-1.5 text-caption font-medium tracking-[.08em] text-dim uppercase">{label}</p>
      <pre className="overflow-x-auto pb-2.5 font-mono text-callout leading-5 print:overflow-visible print:text-[8pt] print:whitespace-pre-wrap">
        {lines.map((l) => (
          <div key={l.n} className={cn("grid grid-cols-[40px_16px_minmax(0,1fr)] pr-3.5", l.changed && tint)}>
            <span className="pr-2 text-right text-dim select-none">{l.n}</span>
            <span className={cn("select-none", sign === "-" ? "text-error" : "text-success")} aria-hidden>
              {l.changed ? sign : " "}
            </span>
            <span className="whitespace-pre print:break-all print:whitespace-pre-wrap">
              {l.changed && <span className="sr-only">{sign === "-" ? "removed: " : "added: "}</span>}
              {l.text || " "}
            </span>
          </div>
        ))}
      </pre>
    </div>
  );
}

function FixCard({ fix, hidden }: { fix: ReportFix; hidden: boolean }) {
  return (
    <article
      aria-labelledby={`fix-${fix.ref}`}
      className={cn("overflow-hidden rounded-md border border-border bg-bg print:mb-3 print:break-inside-avoid print:bg-transparent", hidden && "hidden print:block")}
    >
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border px-4 py-2.5">
        <span className="font-mono text-callout text-dim">{fix.ref}</span>
        <h3 id={`fix-${fix.ref}`} className="text-body font-semibold">
          {fix.title}
        </h3>
        <span className="font-mono text-callout text-muted">{fix.filePath}</span>
        <span className="ml-auto flex items-center gap-3">
          <span className="font-mono text-caption text-dim">
            approved by {fix.approvedBy ?? "—"}
            {fix.commit ? ` · ${fix.commit}` : " · working tree"}
          </span>
          {fix.retest?.status === "passed" ? (
            <span className="inline-flex h-5 items-center gap-1 rounded-sm border border-success/25 bg-success/12 px-1.5 text-caption font-medium text-success" title={`Re-tested in ${fix.retest.sandboxId}`}>
              <CircleCheck size={12} aria-hidden />
              Re-test passed
            </span>
          ) : fix.retest?.status === "failed" ? (
            <span className="inline-flex h-5 items-center gap-1 rounded-sm border border-error/25 bg-error/12 px-1.5 text-caption font-medium text-error">
              <CircleX size={12} aria-hidden />
              Re-test failed
            </span>
          ) : (
            <span className="inline-flex h-5 items-center rounded-sm border border-border px-1.5 text-caption font-medium text-muted">Not re-tested</span>
          )}
        </span>
      </header>
      <div className="grid md:grid-cols-2 md:divide-x md:divide-border print:grid-cols-2 print:divide-x print:divide-border">
        <Code label="Before" lines={fix.before} sign="-" />
        <Code label="After" lines={fix.after} sign="+" />
      </div>
    </article>
  );
}

function ReportSkeleton() {
  return (
    <div className="px-4 py-6 sm:px-8 sm:py-7" role="status" aria-busy="true" aria-label="Loading report">
      <div className="mx-auto flex max-w-[1200px] flex-col gap-8 rounded-lg border border-border bg-surface p-10">
        <div className="flex flex-col gap-3">
          <Skeleton className="h-3 w-28" />
          <Skeleton className="h-7 w-96 max-w-full" />
          <Skeleton className="h-3 w-[480px] max-w-full" />
        </div>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-28 rounded-md" />
          ))}
        </div>
        <div className="grid gap-4 md:grid-cols-3">
          {Array.from({ length: 3 }, (_, i) => (
            <Skeleton key={i} className="h-44 rounded-md" />
          ))}
        </div>
        <Skeleton className="h-72 rounded-md" />
      </div>
    </div>
  );
}
