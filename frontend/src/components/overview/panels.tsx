"use client";

import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { CountUp, Skeleton, languageColor, severityMeta } from "@/components/ui";
import { formatCount } from "@/lib/format";
import type { HealthScore, LanguageShare, RiskyFile, Severity, SeverityCounts } from "@/lib/types";
import { cn } from "@/lib/cn";

const SEVERITIES: Severity[] = ["critical", "high", "medium", "low", "info"];

/** Panel title row: heading + optional right-hand meta/action. */
export function PanelTitle({ id, title, aside }: { id: string; title: string; aside?: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <h2 id={id} className="text-body leading-none font-semibold">
        {title}
      </h2>
      {aside}
    </div>
  );
}

// ── Health score ─────────────────────────────────────────────

const R = 54;
const CIRC = 2 * Math.PI * R;
const bandColor: Record<HealthScore["band"], string> = {
  "at-risk": "text-score-risk",
  "needs-work": "text-warning",
  fair: "text-sev-medium",
  healthy: "text-success",
};

export function HealthCard({ health, pending }: { health: HealthScore | null; pending?: string }) {
  const color = health ? bandColor[health.band] : "text-dim";
  return (
    <section
      aria-labelledby="health-title"
      className="flex animate-rise items-center gap-5.5 rounded-md border border-border bg-surface px-5.5 py-5"
    >
      <div className={cn("relative size-32 shrink-0", color)}>
        <svg width="128" height="128" viewBox="0 0 128 128" aria-hidden>
          <circle cx="64" cy="64" r={R} fill="none" stroke="var(--hover)" strokeWidth="9" />
          {health && (
            <g className="ring-in">
              <circle
                cx="64"
                cy="64"
                r={R}
                fill="none"
                stroke="currentColor"
                strokeWidth="9"
                strokeLinecap="round"
                transform="rotate(-90 64 64)"
                style={{ strokeDasharray: `${(health.score / 100) * CIRC} ${CIRC}` }}
              />
            </g>
          )}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-1">
          {health ? (
            <CountUp value={health.score} className="text-large-title font-medium" />
          ) : (
            <Skeleton className="h-8 w-12" />
          )}
          <span className="font-mono text-caption leading-none text-dim">/ 100</span>
        </div>
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        <h2 id="health-title" className="text-caption leading-none font-medium tracking-[.06em] text-dim uppercase">
          Health score
        </h2>
        {health ? (
          <>
            <p className={cn("text-title-3 leading-tight font-semibold", health.band === "at-risk" ? "text-text" : color)}>{health.label}</p>
            <p className="text-callout leading-normal text-pretty text-muted">{health.summary}</p>
          </>
        ) : (
          <>
            <Skeleton className="h-4 w-20" />
            <p className="text-callout leading-normal text-muted">{pending}</p>
          </>
        )}
      </div>
    </section>
  );
}

// ── Count tile ───────────────────────────────────────────────

export function CountTile({
  icon: Icon,
  iconClass,
  accentClass,
  label,
  value,
  caption,
  onOpen,
  delay = 0,
  unavailable = false,
}: {
  icon: LucideIcon;
  iconClass: string;
  accentClass: string;
  label: string;
  value: number | null;
  caption: string;
  onOpen: () => void;
  delay?: number;
  /** The engine behind this count didn't run: show a dash, not a loading skeleton and never a zero. */
  unavailable?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      style={{ animationDelay: `${delay}ms` }}
      aria-label={value === null ? `${label}: ${caption}` : `${label}: ${value}, ${caption}. Open in workspace`}
      className="flex min-w-0 animate-rise flex-col justify-between gap-5 card rounded-lg border border-border p-4.5 text-left transition-colors hover:border-border-strong hover:bg-elevated"
    >
      <span className="flex items-center gap-2 text-callout leading-tight font-medium text-muted">
        <Icon size={15} className={iconClass} aria-hidden />
        {label}
      </span>
      <span className="flex flex-col gap-2.5">
        {unavailable ? <span className="text-large-title leading-none font-medium text-dim">—</span> : value === null ? <Skeleton className="h-8.5 w-14" /> : <CountUp value={value} className="text-large-title font-medium text-text" />}
        <span className={cn("h-0.5 w-7 rounded-full", value === null ? "bg-border" : accentClass)} aria-hidden />
        <span className="font-mono text-callout leading-tight text-dim">{caption}</span>
      </span>
    </button>
  );
}

// ── Top riskiest files ───────────────────────────────────────

const riskFill: Record<Severity, string> = {
  critical: "bg-sev-critical",
  high: "bg-sev-high",
  medium: "bg-sev-medium",
  low: "bg-sev-low",
  info: "bg-sev-info",
};
const ROW = "grid grid-cols-[24px_minmax(0,1fr)_48px] items-center gap-x-3.5 gap-y-2 @xl:grid-cols-[24px_minmax(0,1fr)_180px_110px_48px]";

export function RiskyFiles({
  files,
  totalFiles,
  onOpenFile,
  onOpenAll,
}: {
  files: RiskyFile[] | null;
  totalFiles: number | null;
  onOpenFile: (file: RiskyFile) => void;
  onOpenAll: () => void;
}) {
  return (
    <section aria-labelledby="risky-title" className="@container flex min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between">
        <h2 id="risky-title" className="text-body leading-none font-semibold">
          Top {files?.length || 5} riskiest files
        </h2>
        {totalFiles !== null && (
          <button type="button" onClick={onOpenAll} className="rounded-xs text-callout font-medium text-muted transition-colors hover:text-text">
            All {formatCount(totalFiles)} files
          </button>
        )}
      </div>
      <div className="overflow-hidden rounded-md border border-border bg-surface">
        <div aria-hidden className={cn(ROW, "hidden h-8.5 border-b border-border px-4.5 text-caption font-medium tracking-[.04em] text-dim uppercase @xl:grid")}>
          <span>#</span>
          <span>File</span>
          <span>Severity</span>
          <span>Risk</span>
          <span className="text-right">Total</span>
        </div>
        {files === null ? (
          <div role="status" aria-busy="true" aria-label="Loading riskiest files">
            {Array.from({ length: 5 }, (_, i) => (
              <div key={i} className={cn(ROW, "h-13 border-b border-hover px-4.5 last:border-0")}>
                <Skeleton className="h-3 w-3" />
                <Skeleton className="h-3 w-48" />
                <Skeleton className="hidden h-3 w-24 @xl:block" />
                <Skeleton className="hidden h-1 w-full @xl:block" />
                <Skeleton className="ml-auto h-3 w-5" />
              </div>
            ))}
          </div>
        ) : files.length === 0 ? (
          <p className="px-4.5 py-8 text-center text-body text-muted">No findings — nothing to rank.</p>
        ) : (
          <ol>
            {files.map((f, i) => {
              const slash = f.path.lastIndexOf("/");
              const sevs = SEVERITIES.filter((s) => f.counts[s] > 0).slice(0, 3);
              return (
                <li key={f.path} className="border-b border-hover last:border-0">
                  <button
                    type="button"
                    onClick={() => onOpenFile(f)}
                    style={{ animationDelay: `${120 + i * 50}ms` }}
                    aria-label={`${f.path}: ${f.total} findings, risk ${f.risk} of 100. Open at first finding`}
                    className={cn(ROW, "w-full animate-rise px-4.5 py-3 text-left transition-colors hover:bg-elevated @xl:h-13 @xl:py-0")}
                  >
                    <span className="font-mono text-callout text-dim">{i + 1}</span>
                    <span className="truncate font-mono text-body" title={f.path}>
                      <span className="text-dim">{f.path.slice(0, slash + 1)}</span>
                      <span className="text-text">{f.path.slice(slash + 1)}</span>
                    </span>
                    <span className="col-start-2 row-start-2 flex gap-2.5 @xl:col-start-auto @xl:row-start-auto">
                      {sevs.map((s) => (
                        <span key={s} className="flex min-w-7.5 items-center gap-1.25 font-mono text-callout text-muted">
                          <span className={cn("size-1.75 rounded-full", severityMeta[s].dot)} />
                          {f.counts[s]}
                        </span>
                      ))}
                    </span>
                    <span className="col-span-2 col-start-2 row-start-3 h-1 overflow-hidden rounded-full bg-hover @xl:col-span-1 @xl:col-start-auto @xl:row-start-auto">
                      <span
                        className={cn("block h-full origin-left animate-grow rounded-full", riskFill[f.topSeverity])}
                        style={{ width: `${f.risk}%`, animationDelay: `${200 + i * 50}ms` }}
                      />
                    </span>
                    <span className="col-start-3 row-start-1 text-right font-mono text-body font-medium @xl:col-start-auto @xl:row-start-auto">
                      {f.total}
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </section>
  );
}

// ── Stacked bar (shared by severity + languages) ─────────────

function StackedBar({ segments, label }: { segments: { value: number; className: string }[]; label: string }) {
  return (
    <div role="img" aria-label={label} className="flex h-2 origin-left animate-grow gap-0.5 overflow-hidden rounded-full">
      {segments
        .filter((s) => s.value > 0)
        .map((s, i) => (
          <span key={i} className={s.className} style={{ flexGrow: s.value, flexBasis: 0 }} />
        ))}
    </div>
  );
}

// ── Severity distribution ────────────────────────────────────

export function SeverityDistribution({ counts, total }: { counts: SeverityCounts | null; total: number | null }) {
  return (
    <section aria-labelledby="sev-title" className="flex flex-col gap-3.5 rounded-md border border-border bg-surface px-5 py-4.5">
      <PanelTitle
        id="sev-title"
        title="Severity distribution"
        aside={total !== null && <span className="font-mono text-callout leading-none text-dim">{formatCount(total)} findings</span>}
      />
      {counts === null ? (
        <div role="status" aria-busy="true" className="flex flex-col gap-3">
          <Skeleton className="h-2 w-full rounded-full" />
          <Skeleton className="h-3 w-full" />
          <p className="text-callout text-dim">Available when the scan completes.</p>
        </div>
      ) : (
        <>
          <StackedBar
            label={SEVERITIES.map((s) => `${severityMeta[s].label} ${counts[s]}`).join(", ")}
            segments={SEVERITIES.map((s) => ({ value: counts[s], className: riskFill[s] }))}
          />
          <dl className="flex justify-between">
            {SEVERITIES.map((s) => (
              <div key={s} className="flex flex-col-reverse gap-1.5">
                <dt className="text-caption leading-none text-dim">{severityMeta[s].label}</dt>
                <dd className="flex items-center gap-1.5 font-mono text-callout leading-none text-muted">
                  <span className={cn("size-1.75 rounded-full", severityMeta[s].dot)} aria-hidden />
                  {counts[s]}
                </dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </section>
  );
}

// ── Languages ────────────────────────────────────────────────

const kLoc = (loc: number) => (loc >= 1000 ? `${(loc / 1000).toFixed(1)}k` : String(loc));

export function LanguagesPanel({ languages }: { languages: LanguageShare[] | null }) {
  const total = languages?.reduce((n, l) => n + l.loc, 0) ?? 0;
  const pct = (loc: number) => Math.round((loc / total) * 100);
  const listed = languages?.filter((l) => l.name !== "Other").slice(0, 4) ?? [];
  return (
    <section aria-labelledby="lang-title" className="flex flex-col gap-3.5 rounded-md border border-border bg-surface px-5 py-4.5">
      <PanelTitle
        id="lang-title"
        title="Languages"
        aside={languages && <span className="font-mono text-callout leading-none text-dim">{kLoc(total)} LOC</span>}
      />
      {languages === null ? (
        <div role="status" aria-busy="true" className="flex flex-col gap-3">
          <Skeleton className="h-2 w-full rounded-full" />
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-3 w-full" />
          ))}
        </div>
      ) : (
        <>
          <StackedBar
            label={languages.map((l) => `${l.name} ${pct(l.loc)}%`).join(", ")}
            segments={languages.map((l) => ({ value: l.loc, className: languageColor(l.name) }))}
          />
          <ul className="flex flex-col gap-2.5">
            {listed.map((l) => (
              <li key={l.name} className="flex items-center gap-2.5 text-callout leading-none text-muted">
                <span className={cn("size-2 rounded-[2px]", languageColor(l.name))} aria-hidden />
                {l.name}
                <span className="ml-auto font-mono text-callout text-text">{kLoc(l.loc)}</span>
                <span className="w-10 text-right font-mono text-callout text-dim">{pct(l.loc)}%</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
