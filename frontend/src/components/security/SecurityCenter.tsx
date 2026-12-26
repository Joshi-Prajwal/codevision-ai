"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Download, Filter, Play, ShieldCheck, ShieldOff, X } from "lucide-react";
import {
  Button,
  CountUp,
  EmptyState,
  ErrorState,
  EvidenceBadge,
  ProgressBar,
  SeverityBadge,
  Skeleton,
  StatusPill,
  evidenceMeta,
  severityMeta,
  toast,
  FilterMenu,
} from "@/components/ui";
import * as api from "@/services/api";
import { timeAgo } from "@/lib/format";
import { isActive } from "@/lib/queue";
import { SEVERITIES, TOOLS, byCategory, categoryOf, countBy, posture, scoreTone, toSarif } from "@/lib/security";
import type { Evidence, Finding, SecurityCenterData, SecurityRow, Severity } from "@/lib/types";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";
import { StatusMark, locationOf, useOpenFinding } from "./shared";

type Status = Finding["status"];
const STATUSES: { id: Status; label: string; tone: string }[] = [
  { id: "open", label: "Open", tone: "text-text" },
  { id: "fixed", label: "Fixed", tone: "text-success" },
  { id: "resolved", label: "Resolved", tone: "text-success" },
  { id: "dismissed", label: "Dismissed", tone: "text-dim" },
];
const BAR_SEVERITIES: Severity[] = ["critical", "high", "medium", "low"];

interface Filters {
  status: Status;
  severity: Severity | null;
  repoId: string | null;
  tool: string | null;
  evidence: Evidence | null;
  category: string | null;
  query: string;
}
const NO_FILTERS: Omit<Filters, "status"> = { severity: null, repoId: null, tool: null, evidence: null, category: null, query: "" };

function download(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/sarif+json" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  URL.revokeObjectURL(url);
}

export function SecurityCenter() {
  const queue = useApp((s) => s.queue);
  const rescan = useApp((s) => s.rescan);
  const [data, setData] = useState<SecurityCenterData | null>(null);
  const [error, setError] = useState(false);
  const [filters, setFilters] = useState<Filters>({ status: "open", ...NO_FILTERS });
  const set = (patch: Partial<Filters>) => setFilters((f) => ({ ...f, ...patch }));
  const openFinding = useOpenFinding();

  // Reload whenever a scan finishes, so new results show up.
  const finished = queue.filter((j) => j.status === "done").length;
  useEffect(() => {
    let live = true;
    api
      .getSecurityCenter()
      .then((d) => live && (setData(d), setError(false)))
      .catch(() => live && setError(true));
    return () => {
      live = false;
    };
  }, [finished]);

  const scanning = queue.filter((j) => isActive(j) || j.status === "queued");
  const rows = useMemo(() => data?.rows ?? [], [data]);
  const open = useMemo(() => rows.filter((r) => r.finding.status === "open"), [rows]);
  // Live: only repositories whose security stage actually ran count toward the numbers; the others say why not.
  const security = useMemo(() => {
    if (!LIVE || !data) return { ran: data?.repos.length ?? 0, missing: [] as { name: string; why: string }[] };
    const missing: { name: string; why: string }[] = [];
    let ran = 0;
    for (const r of data.repos) {
      if (queue.findLast((j) => j.repoId === r.id && j.status === "done" && api.stageRan(j.security))) ran++;
      else {
        const last = queue.findLast((j) => j.repoId === r.id && (j.status === "done" || j.status === "failed" || j.status === "cancelled"));
        const stage = last?.security;
        missing.push({
          name: r.fullName,
          why: !last ? "not scanned yet" : last.status !== "done" ? `the scan ${last.status === "cancelled" ? "was cancelled" : "failed"}` : stage ? (stage.status === "skipped" ? `the security scan didn't run${stage.message ? ` (${stage.message})` : ""}` : `the security scan failed${stage.message ? `: ${stage.message}` : ""}`) : "the security scan wasn't selected",
        });
      }
    }
    return { ran, missing };
  }, [data, queue]);
  const score = useMemo(() => (data ? posture(rows, security.ran) : null), [rows, data, security.ran]);
  const categories = useMemo(() => byCategory(open), [open]);
  const statusCounts = countBy(rows, (r) => r.finding.status);
  const tools = TOOLS.filter((t) => rows.some((r) => r.tool === t));

  const q = filters.query.trim().toLowerCase();
  const visible = rows.filter(
    (r) =>
      r.finding.status === filters.status &&
      (!filters.severity || r.finding.severity === filters.severity) &&
      (!filters.repoId || r.repoId === filters.repoId) &&
      (!filters.tool || r.tool === filters.tool) &&
      (!filters.evidence || r.finding.evidence === filters.evidence) &&
      (!filters.category || categoryOf(r.finding) === filters.category) &&
      (!q || `${r.finding.title} ${categoryOf(r.finding)} ${r.repoName} ${locationOf(r)} ${r.finding.cwe ?? ""} ${r.tool}`.toLowerCase().includes(q)),
  );
  const filtered = Object.entries(NO_FILTERS).some(([k, v]) => filters[k as keyof typeof NO_FILTERS] !== v);

  const runFullScan = async () => {
    const busy = new Set(scanning.map((j) => j.repoId));
    const targets = (data?.repos ?? []).filter((r) => !busy.has(r.id));
    await Promise.all(targets.map((r) => rescan(r.id, true))); // a full scan: the code review covers every file again, not only changed ones
    toast(targets.length ? `Queued ${targets.length} ${targets.length === 1 ? "repository" : "repositories"} for a full scan` : "Every repository is already scanning", {
      description: targets.length ? "Scans run in isolated containers; results appear here as each finishes." : undefined,
      tone: targets.length ? "success" : "info",
    });
  };
  const exportSarif = () => {
    download(`codevision-security-${new Date().toISOString().slice(0, 10)}.sarif`, toSarif(visible));
    toast(`Exported ${visible.length} ${visible.length === 1 ? "result" : "results"} as SARIF`, { tone: "success" });
  };

  const openRow = (r: SecurityRow) => (r.finding.status === "open" ? openFinding(r.finding) : undefined);

  return (
    <div className="flex min-h-full flex-col gap-5 px-4 py-6 sm:px-10 sm:py-7">
      {/* Header */}
      <header className="flex flex-wrap items-end justify-between gap-5">
        <div className="flex min-w-0 flex-col gap-2">
          <h1 className="text-title-1 leading-tight font-semibold tracking-[-0.01em]">Security Center</h1>
          {data ? (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-body text-muted">
              <span>{data.repos.length} repositories</span>
              <span className="text-border" aria-hidden>·</span>
              <span>
                last full scan <span className="font-mono text-text">{data.lastFullScanAt ? timeAgo(data.lastFullScanAt) : "never"}</span>
              </span>
              {tools.length > 0 && (
                <>
                  <span className="text-border" aria-hidden>·</span>
                  <span>engines: {tools.join(", ")}</span>
                </>
              )}
            </p>
          ) : (
            <Skeleton className="h-3.5 w-80 max-w-full" />
          )}
        </div>
        <div className="flex shrink-0 gap-2.5 max-sm:w-full max-sm:flex-col">
          <Button variant="outline" icon={Download} disabled={!data || visible.length === 0} onClick={exportSarif} className="max-sm:w-full">
            Export SARIF
          </Button>
          <Button variant="primary" icon={Play} disabled={!data} onClick={runFullScan} className="max-sm:w-full">
            Run full scan
          </Button>
        </div>
      </header>

      {/* Mid-scan: results stay from each repo's last completed scan while new ones run. */}
      {scanning.length > 0 && data && (
        <section aria-label="Scans in progress" className="flex animate-rise flex-col gap-2.5 rounded-md border border-border bg-surface px-4 py-3">
          <p className="text-callout text-muted">
            <span className="font-medium text-text">
              Scanning {scanning.length} {scanning.length === 1 ? "repository" : "repositories"}
            </span>{" "}
            — numbers below use each repository&apos;s last completed scan and update as scans finish.
          </p>
          <ul className="grid gap-x-6 gap-y-2 sm:grid-cols-2 xl:grid-cols-3">
            {scanning.map((j) => {
              const repo = data.repos.find((r) => r.id === j.repoId);
              return (
                <li key={j.id} className="flex min-w-0 items-center gap-2.5">
                  <span className="min-w-0 flex-1 truncate font-mono text-callout">{repo?.fullName}</span>
                  <StatusPill status={j.status} />
                  <span className="w-20 shrink-0">
                    <ProgressBar value={j.progress} size={3} label={`${repo?.name} scan progress`} />
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {LIVE && data && security.ran > 0 && security.missing.length > 0 && (
        <p role="status" className="rounded-md border border-warning/30 bg-warning/8 px-4 py-2.5 text-callout text-muted">
          <span className="font-medium text-text">Not included below:</span> {security.missing.map((m) => `${m.name} (${m.why})`).join("; ")}.
        </p>
      )}

      {error ? (
        <ErrorState
          title="Couldn't load security results"
          description="Check your connection and try again."
          onRetry={() => api.getSecurityCenter().then((d) => (setData(d), setError(false)), () => setError(true))}
          className="rounded-md border border-border bg-surface"
        />
      ) : LIVE && data && security.ran === 0 ? (
        // No security findings is not "clean" when nothing was checked: say so, with no posture score.
        <EmptyState
          icon={ShieldOff}
          title="No security results yet"
          description={
            data.repos.length === 0
              ? "Add a repository and run a scan to see its security results here."
              : `No repository has been security-checked, so there is no posture score or vulnerability list. ${security.missing.map((m) => `${m.name}: ${m.why.replace(/[.\s]+$/, "")}.`).join(" ")} Code review findings are in each repository's workspace.`
          }
          className="rounded-md border border-dashed border-border-strong py-12"
        />
      ) : !data || !score ? (
        <CenterSkeleton />
      ) : (
        <>
          {/* Posture · severity tiles · by category */}
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-[260px_repeat(4,minmax(0,1fr))_340px]">
            <section
              aria-label={`Posture score ${score.score} out of 100, grade ${score.grade}, ${score.delta >= 0 ? "up" : "down"} ${Math.abs(score.delta)} versus last week`}
              className="col-span-2 flex animate-rise items-center gap-4.5 rounded-md border border-border bg-surface p-4.5 md:col-span-4 xl:col-span-1"
            >
              <span className={cn("flex size-16 shrink-0 items-center justify-center rounded-md border border-border-strong bg-bg font-mono text-large-title font-medium", scoreTone(score.score))}>
                {score.grade}
              </span>
              <div className="flex min-w-0 flex-col gap-1.5">
                <span className="text-callout text-muted">Posture score</span>
                <span className="flex items-baseline gap-0.5">
                  <CountUp value={score.score} className="text-large-title font-medium" />
                  <span className="font-mono text-callout text-dim">/100</span>
                </span>
                <span className={cn("font-mono text-caption", score.delta > 0 ? "text-success" : score.delta < 0 ? "text-error" : "text-dim")}>
                  {score.delta > 0 ? "+" : ""}
                  {score.delta} vs last wk
                </span>
              </div>
            </section>

            {BAR_SEVERITIES.map((sev, i) => {
              const items = open.filter((r) => r.finding.severity === sev);
              const repos = new Set(items.map((r) => r.repoId)).size;
              const active = filters.severity === sev;
              return (
                <button
                  key={sev}
                  type="button"
                  aria-pressed={active}
                  onClick={() => set({ status: "open", severity: active ? null : sev })}
                  style={{ animationDelay: `${40 + i * 40}ms` }}
                  aria-label={`${severityMeta[sev].label}: ${items.length} open in ${repos} ${repos === 1 ? "repository" : "repositories"}. ${active ? "Clear filter" : "Filter table"}`}
                  className={cn(
                    "flex min-h-32 animate-rise flex-col justify-between card rounded-lg border p-4 text-left transition-colors hover:bg-elevated",
                    active ? "border-border-stronger bg-elevated" : "border-border",
                  )}
                >
                  <span className="flex items-center gap-2 text-callout font-medium text-muted">
                    <span className={cn("size-1.75 rounded-full", severityMeta[sev].dot)} aria-hidden />
                    {severityMeta[sev].label}
                  </span>
                  <span className="flex items-end justify-between gap-2">
                    <CountUp value={items.length} className={cn("text-large-title font-medium", items.length ? severityMeta[sev].text : "text-dim")} />
                    <span className="font-mono text-caption text-dim">
                      {repos} {repos === 1 ? "repo" : "repos"}
                    </span>
                  </span>
                </button>
              );
            })}

            <section
              aria-labelledby="by-category"
              style={{ animationDelay: "200ms" }}
              className="col-span-2 flex animate-rise flex-col gap-2.5 rounded-md border border-border bg-surface p-4 md:col-span-4 xl:col-span-1"
            >
              <div className="flex items-baseline justify-between">
                <h2 id="by-category" className="text-body font-medium">
                  By category
                </h2>
                <span className="font-mono text-caption text-dim">{open.length} open</span>
              </div>
              {categories.length === 0 ? (
                <p className="text-callout text-dim">No open vulnerabilities.</p>
              ) : (
                <ul className="flex flex-col gap-1">
                  {categories.slice(0, 6).map(([cat, n]) => {
                    const max = categories[0][1];
                    const inCat = open.filter((r) => categoryOf(r.finding) === cat);
                    const active = filters.category === cat;
                    const breakdown = BAR_SEVERITIES.map((s) => [s, inCat.filter((r) => r.finding.severity === s).length] as const).filter(([, c]) => c);
                    return (
                      <li key={cat}>
                        <button
                          type="button"
                          aria-pressed={active}
                          onClick={() => set({ status: "open", category: active ? null : cat })}
                          className={cn(
                            "grid w-full grid-cols-[108px_minmax(0,1fr)_20px] items-center gap-3 rounded-xs py-0.5 text-left text-callout transition-colors",
                            active ? "text-text" : "text-muted hover:text-text",
                          )}
                        >
                          <span className="truncate">{cat}</span>
                          <span className="flex h-1.5 overflow-hidden rounded-full bg-hover" aria-hidden>
                            {breakdown.map(([s, c]) => (
                              <span key={s} className={cn("h-full", severityMeta[s].dot)} style={{ width: `${(c / max) * 100}%` }} />
                            ))}
                          </span>
                          <span className="text-right font-mono text-caption text-text">{n}</span>
                          <span className="sr-only">
                            open: {breakdown.map(([s, c]) => `${c} ${s}`).join(", ")}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>

          {/* Vulnerabilities */}
          <section aria-labelledby="vulns-title" className="flex min-w-0 flex-col rounded-md border border-border bg-surface">
            <h2 id="vulns-title" className="sr-only">
              Vulnerabilities
            </h2>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2.5">
              <div role="radiogroup" aria-label="Status" className="-my-2.5 mr-2 flex flex-wrap items-stretch gap-x-4">
                {STATUSES.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    role="radio"
                    aria-checked={filters.status === s.id}
                    onClick={() => set({ status: s.id })}
                    className={cn(
                      "relative flex h-11 items-center gap-1.5 text-body font-medium transition-colors",
                      filters.status === s.id ? "text-text after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-full after:bg-accent" : "text-muted hover:text-text",
                    )}
                  >
                    {s.label}
                    <span className={cn("font-mono text-caption", s.tone === "text-text" ? "text-dim" : s.tone)}>{statusCounts.get(s.id) ?? 0}</span>
                  </button>
                ))}
              </div>
              <FilterMenu
                label="Severity"
                value={filters.severity ? severityMeta[filters.severity].label : null}
                onClear={() => set({ severity: null })}
                items={SEVERITIES.filter((s) => s !== "info").map((s) => ({ label: severityMeta[s].label, checked: filters.severity === s, onSelect: () => set({ severity: s }) }))}
              />
              <FilterMenu
                label="Repo"
                value={data.repos.find((r) => r.id === filters.repoId)?.name ?? null}
                onClear={() => set({ repoId: null })}
                items={data.repos.map((r) => ({ label: r.fullName, checked: filters.repoId === r.id, onSelect: () => set({ repoId: r.id }) }))}
              />
              <FilterMenu
                label="Engine"
                value={filters.tool}
                onClear={() => set({ tool: null })}
                items={tools.map((t) => ({ label: t, checked: filters.tool === t, onSelect: () => set({ tool: t }) }))}
              />
              <FilterMenu
                label="Evidence"
                value={filters.evidence ? evidenceMeta[filters.evidence].label : null}
                onClear={() => set({ evidence: null })}
                items={(["validated", "ai", "deterministic"] as const).map((e) => ({ label: evidenceMeta[e].label, checked: filters.evidence === e, onSelect: () => set({ evidence: e }) }))}
              />
              {filters.category && (
                <button
                  type="button"
                  onClick={() => set({ category: null })}
                  className="flex h-7 items-center gap-1.5 rounded-sm border border-accent/35 bg-accent/10 px-2 text-callout text-link"
                >
                  Type: {filters.category}
                  <X size={12} aria-label="Clear type filter" />
                </button>
              )}
              <label className="flex h-7.5 w-full items-center gap-2 rounded-sm border border-border bg-bg px-2.5 focus-within:border-focus sm:ml-auto sm:w-64">
                <Filter size={13} className="shrink-0 text-dim" aria-hidden />
                <input
                  value={filters.query}
                  onChange={(e) => set({ query: e.target.value })}
                  placeholder="Filter by type, file, CWE…"
                  aria-label="Filter by type, file, CWE"
                  className="min-w-0 flex-1 bg-transparent text-callout outline-none placeholder:text-dim"
                />
              </label>
            </div>

            <p className="sr-only" aria-live="polite">
              {visible.length} {filters.status} {visible.length === 1 ? "finding" : "findings"} shown
            </p>

            {visible.length === 0 ? (
              filters.status === "open" && open.length === 0 ? (
                <EmptyState icon={ShieldCheck} title="No security issues — clean scan ✓" description="No open vulnerabilities across your repositories." className="py-12 [&_svg]:text-success" />
              ) : (
                <EmptyState
                  icon={Filter}
                  title={filtered ? "No findings match these filters" : `No ${filters.status} findings`}
                  action={
                    filtered ? (
                      <Button variant="outline" size="sm" onClick={() => setFilters((f) => ({ ...f, ...NO_FILTERS }))}>
                        Clear filters
                      </Button>
                    ) : undefined
                  }
                  className="py-12"
                />
              )
            ) : (
              <>
                {/* Wide: table */}
                <div className="hidden overflow-x-auto md:block">
                  <table aria-label={`${filters.status} vulnerabilities`} className="w-full border-collapse text-body">
                    <thead>
                      <tr className="border-b border-border text-left text-caption tracking-[.06em] text-dim uppercase">
                        <th scope="col" className="h-9 pr-3 pl-4 font-medium">Type</th>
                        <th scope="col" className="px-3 font-medium">Severity</th>
                        <th scope="col" className="px-3 font-medium">Location</th>
                        <th scope="col" className="px-3 font-medium">Engine</th>
                        <th scope="col" className="px-3 font-medium">Evidence</th>
                        <th scope="col" className="pr-4 pl-3 font-medium">Status</th>
                      </tr>
                    </thead>
                    <tbody key={JSON.stringify(filters)}>
                      {visible.map((r) => (
                        <tr
                          key={r.finding.id}
                          onClick={() => openRow(r)}
                                          className={cn("border-b border-border last:border-0", r.finding.status === "open" && "cursor-pointer transition-colors hover:bg-hover")}
                        >
                          <td className="h-10.5 max-w-80 pr-3 pl-4">
                            <FindingLink row={r} onOpen={openFinding} />
                          </td>
                          <td className="px-3">
                            <SeverityBadge severity={r.finding.severity} />
                          </td>
                          <td className="max-w-96 px-3 font-mono text-callout">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <Link
                                href={`/security/${r.repoId}`}
                                onClick={(e) => e.stopPropagation()}
                                className="shrink-0 rounded-xs text-dim hover:text-link hover:underline"
                                title={`Security report for ${r.repoName}`}
                              >
                                {r.repoName}
                              </Link>
                              <span className="text-border" aria-hidden>·</span>
                              <span className="truncate text-text">
                                {r.finding.filePath}
                                {r.line && <span className="text-dim">:{r.line}</span>}
                              </span>
                            </span>
                          </td>
                          <td className="px-3 font-mono text-callout text-muted">{r.tool}</td>
                          <td className="px-3">
                            <EvidenceBadge evidence={r.finding.evidence} />
                          </td>
                          <td className="pr-4 pl-3 whitespace-nowrap">
                            <StatusMark status={r.finding.status} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Narrow: cards */}
                <ul key={JSON.stringify(filters)} aria-label={`${filters.status} vulnerabilities`} className="flex flex-col divide-y divide-border md:hidden">
                  {visible.map((r) => (
                    <li key={r.finding.id} className="flex flex-col gap-2 px-4 py-3">
                      <div className="flex items-start justify-between gap-3">
                        <FindingLink row={r} onOpen={openFinding} />
                        <SeverityBadge severity={r.finding.severity} className="shrink-0" />
                      </div>
                      <span className="truncate font-mono text-callout">
                        <span className="text-dim">{r.repoName} · </span>
                        {locationOf(r)}
                      </span>
                      <span className="flex flex-wrap items-center gap-2.5">
                        <span className="font-mono text-callout text-muted">{r.tool}</span>
                        <EvidenceBadge evidence={r.finding.evidence} />
                        <span className="ml-auto">
                          <StatusMark status={r.finding.status} />
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>
        </>
      )}
    </div>
  );
}

/** The row's real control: opens open findings in the workspace, resolved ones go to the repo's report. */
function FindingLink({ row, onOpen }: { row: SecurityRow; onOpen: (f: Finding) => void }) {
  const cls = "rounded-xs text-left font-medium text-text hover:text-link focus-visible:text-link";
  if (row.finding.status !== "open") {
    return (
      <Link href={`/security/${row.repoId}`} onClick={(e) => e.stopPropagation()} className={cn(cls, "text-muted")}>
        {row.finding.title}
        <span className="sr-only"> — open {row.repoName} security report</span>
      </Link>
    );
  }
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onOpen(row.finding);
      }}
      className={cls}
    >
      {row.finding.title}
      <span className="sr-only"> — open in workspace</span>
    </button>
  );
}

function CenterSkeleton() {
  return (
    <div className="flex flex-col gap-5" role="status" aria-busy="true" aria-label="Loading security results">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-[260px_repeat(4,minmax(0,1fr))_340px]">
        <Skeleton className="col-span-2 h-32 rounded-md md:col-span-4 xl:col-span-1" />
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} className="h-32 rounded-md" />
        ))}
        <Skeleton className="col-span-2 h-32 rounded-md md:col-span-4 xl:col-span-1" />
      </div>
      <div className="flex flex-col gap-3 rounded-md border border-border bg-surface p-4">
        <Skeleton className="h-4 w-80 max-w-full" />
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-3.5" />
        ))}
      </div>
    </div>
  );
}

