"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { CircleAlert, Download, FileText, Printer, RefreshCw, Search, TriangleAlert } from "lucide-react";
import { Badge, Button, Dropdown, EmptyState, ErrorState, EngineBadge, EvidenceBadge, SeverityBadge, Skeleton, severityMeta, toast } from "@/components/ui";
import { FixChip } from "@/components/workspace/FixChip";
import { HealthCard } from "@/components/overview/panels";
import { ExportMenu } from "./ExportMenu";
import * as api from "@/services/api";
import { localDateTime, timeAgo } from "@/lib/format";
import type { Evidence, Severity, StoredReport, StoredReportBrief } from "@/lib/types";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";

// A report built from what the database stores about a scan: no model call, no GitHub call. It says what the scan covered and
// what it did not (the "Not reviewed" section), and only shows a health score for a scan that finished with results.

const SEVS: Severity[] = ["critical", "high", "medium", "low", "info"];
const TIER_EVIDENCE: Record<"deterministic" | "ai_suggestion" | "validated", Evidence> = { deterministic: "deterministic", ai_suggestion: "ai", validated: "validated" };
const TIER_LABEL = { deterministic: "Deterministic rule", ai_suggestion: "AI suggestion", validated: "Validated" } as const;
const ENGINE_LABEL = { review: "Code review", security: "Security engine" } as const;
const duration = (sec: number | null) => (sec === null ? "unknown" : sec >= 60 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${sec}s`);
const when = (iso: string | null) => (iso ? localDateTime(iso) : "unknown");

function Panel({ id, title, aside, children, className }: { id: string; title: string; aside?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <section aria-labelledby={id} className={cn("flex min-w-0 flex-col gap-3 rounded-md border border-border bg-surface px-5 py-4.5 print:break-inside-avoid", className)}>
      <div className="flex items-baseline justify-between gap-3">
        <h2 id={id} className="text-body leading-none font-semibold">
          {title}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** The repository's newest report, built now (from stored data) when it has none yet. */
async function fetchReport(repoId: string): Promise<{ report: StoredReport; briefs: StoredReportBrief[] }> {
  const first = (await api.listReports(repoId)).reports[0];
  const report = first ? await api.getStoredReport(first.id) : await api.generateReport(repoId);
  return { report, briefs: (await api.listReports(repoId)).reports };
}

export function StoredReportView({ repoId }: { repoId: string }) {
  const repo = useApp((s) => s.repos.find((r) => r.id === repoId));
  const reposStatus = useApp((s) => s.reposStatus);
  const latestDone = useApp((s) => s.queue.findLast((j) => j.repoId === repoId && j.status === "done"));
  const setActiveRepo = useApp((s) => s.setActiveRepo);
  const [report, setReport] = useState<StoredReport | null>(null);
  const [briefs, setBriefs] = useState<StoredReportBrief[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [filter, setFilter] = useState("");

  useEffect(() => {
    if (repo) setActiveRepo(repo.id);
  }, [repo, setActiveRepo]);

  const [nonce, setNonce] = useState(0);
  const hasRepo = Boolean(repo);
  useEffect(() => {
    if (!hasRepo) return;
    let live = true;
    fetchReport(repoId)
      .then((r) => {
        if (!live) return;
        setBriefs(r.briefs);
        setReport(r.report);
        setError(null);
      })
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Couldn't load the report."));
    return () => {
      live = false;
    };
  }, [hasRepo, repoId, nonce]);

  const regenerate = async (scanId?: string) => {
    setWorking(true);
    try {
      const r = await api.generateReport(repoId, scanId);
      setReport(r);
      setBriefs((await api.listReports(repoId)).reports);
      toast("Report built from stored data", { description: "No model was asked and nothing was read from GitHub.", tone: "success" });
    } catch (e) {
      toast("Couldn't build the report", { tone: "error", description: e instanceof Error ? e.message : undefined });
    } finally {
      setWorking(false);
    }
  };
  const open = async (id: string) => {
    try {
      setReport(await api.getStoredReport(id));
    } catch (e) {
      toast("Couldn't open that report", { tone: "error", description: e instanceof Error ? e.message : undefined });
    }
  };

  const findings = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (report?.findings ?? []).filter((f) => !q || `${f.title} ${f.file} ${f.severity} ${f.engine} ${f.category}`.toLowerCase().includes(q));
  }, [report, filter]);

  if (!repo) {
    return reposStatus === "ready" ? (
      <div className="p-10">
        <ErrorState title="Repository not found" description="It may have been removed from CodeVision." />
        <div className="flex justify-center">
          <Link href="/home" className="rounded-xs text-body text-link hover:underline">
            Back to dashboard
          </Link>
        </div>
      </div>
    ) : (
      <ReportSkeleton />
    );
  }
  if (error) {
    return (
      <div className="px-4 py-6 sm:px-10 sm:py-7">
        <ErrorState title={/hasn't been scanned/.test(error) ? "Nothing to report yet" : "Couldn't build the report"} description={error} onRetry={() => { setError(null); setNonce((n) => n + 1); }} className="rounded-md border border-border bg-surface" />
      </div>
    );
  }
  if (!report) return <ReportSkeleton />;

  const h = report.header;
  const c = report.counts;
  const stale = latestDone && report.scanId && latestDone.id !== report.scanId;
  const healthSummary = report.health?.basis ?? (report.health ? "Computed from the open findings of this scan." : "");
  return (
    <div className="flex min-h-full flex-col gap-5 px-4 py-6 sm:px-10 sm:py-7 print:px-0 print:py-0">
      <header className="flex flex-wrap items-end justify-between gap-5">
        <div className="flex min-w-0 flex-col gap-2.5">
          <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-callout leading-none text-dim print:hidden">
            <Link href={`/repo/${repoId}`} className="rounded-xs transition-colors hover:text-text">
              Scan overview
            </Link>
            <span aria-hidden>/</span>
            <span aria-current="page" className="text-muted">
              Report
            </span>
          </nav>
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <h1 className="truncate font-mono text-title-1 leading-tight font-semibold tracking-[-0.01em]">{h.repo}</h1>
            {!LIVE && report.sample && <Badge tone="warning">Sample data</Badge>}
            {h.status !== "done" && <Badge tone="error">{h.status === "failed" ? "Scan failed" : "Scan cancelled"}</Badge>}
          </div>
          <p className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 font-mono text-callout text-muted">
            <span>{h.branch}</span>
            <span className="text-border" aria-hidden>·</span>
            <span>{h.commit || "no commit"}</span>
            <span className="text-border" aria-hidden>·</span>
            <span>scanned {when(h.scannedAt)}</span>
            <span className="text-border" aria-hidden>·</span>
            <span>
              engines that ran: {h.engines.ran.length ? h.engines.ran.map((e) => ENGINE_LABEL[e]).join(" + ") : h.analysis === "Rules only" ? "none (rules only)" : "none"}
            </span>
            {h.mode && (
              <>
                <span className="text-border" aria-hidden>·</span>
                <span>{h.mode}</span>
              </>
            )}
          </p>
          <p className="text-callout text-dim">
            Built from stored data {timeAgo(report.generatedAt)}: the counts are as of then (dismissals, re-checks and reverts since are not in it until you regenerate).
            {!LIVE && report.sample ? " Sample report (mock mode)." : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2.5 print:hidden max-sm:w-full">
          {briefs.length > 1 && (
            <Dropdown
              label="Choose a report"
              align="end"
              triggerClassName="h-9 gap-2 border border-border-strong px-3.5 text-body font-medium"
              trigger={<>Report: {report.header.commit || "scan"}</>}
              items={briefs.map((b) => ({ label: `${localDateTime(b.generatedAt)} · ${b.commit || "scan"} · ${b.status}`, checked: b.id === report.id, onSelect: () => void open(b.id) }))}
            />
          )}
          <Button variant="outline" icon={RefreshCw} loading={working} onClick={() => void regenerate(report.scanId ?? undefined)}>
            Regenerate
          </Button>
          <ExportMenu repoId={repoId} scanId={report.scanId} codeScanning />
          {LIVE ? (
            <a
              href={api.reportPdfHref(report.id)}
              className="inline-flex h-9 items-center gap-2 rounded-md bg-accent px-3.5 text-body font-medium text-on-accent transition-colors hover:bg-accent-strong"
            >
              <Download size={16} aria-hidden />
              Download PDF
            </a>
          ) : (
            <Button variant="primary" icon={FileText} onClick={() => toast("The PDF is built by the server", { description: "In mock mode, use Print to save this page as a PDF." })}>
              Download PDF
            </Button>
          )}
          <Button variant="ghost" icon={Printer} onClick={() => window.print()}>
            Print
          </Button>
        </div>
      </header>

      {stale && (
        <p role="status" className="flex flex-wrap items-center gap-3 rounded-sm border border-warning/30 bg-warning/8 px-3 py-2 text-callout text-muted print:hidden">
          <TriangleAlert size={14} className="text-warning" aria-hidden />
          <span className="min-w-0 flex-1">A newer scan finished after this report was built.</span>
          <Button size="sm" variant="outline" loading={working} onClick={() => void regenerate()}>
            Build the report for the newer scan
          </Button>
        </p>
      )}

      <div className="grid gap-3 xl:grid-cols-[400px_minmax(0,1fr)]">
        {report.health ? (
          <HealthCard health={{ score: report.health.score, band: report.health.band, label: report.health.label, summary: healthSummary }} />
        ) : (
          <Panel id="health-title" title="Health score">
            <p role="status" className="flex items-start gap-2 text-body leading-relaxed text-muted">
              <CircleAlert size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden />
              {report.healthNote}
            </p>
          </Panel>
        )}
        <Panel id="counts-title" title="Open findings" aside={c.open !== null && <span className="font-mono text-callout leading-none text-dim">{c.open} total</span>}>
          {c.severity ? (
            <>
              <dl className="grid grid-cols-5 gap-2">
                {SEVS.map((s) => (
                  <div key={s} className="flex flex-col-reverse gap-1.5 rounded-sm border border-border px-3 py-2">
                    <dt className="text-caption leading-none text-dim">{severityMeta[s].label}</dt>
                    <dd className="flex items-center gap-1.5 font-mono text-title-3 leading-none">
                      <span className={cn("size-1.75 rounded-full", severityMeta[s].dot)} aria-hidden />
                      {c.severity![s]}
                    </dd>
                  </div>
                ))}
              </dl>
              <p className="flex flex-wrap gap-x-5 gap-y-1 text-callout text-muted">
                <span>
                  By engine: Code review <span className="font-mono text-text">{c.engine?.review ?? 0}</span> · Security engine <span className="font-mono text-text">{c.engine?.security ?? 0}</span>
                </span>
                <span>
                  By evidence: {(["deterministic", "ai_suggestion", "validated"] as const).map((t) => `${TIER_LABEL[t]} ${c.tier?.[t] ?? 0}`).join(" · ")}
                </span>
              </p>
            </>
          ) : (
            <p className="text-body leading-relaxed text-muted">No engine produced results in this scan, so there are no counts. This is not a clean result.</p>
          )}
          <p className="text-callout text-dim">
            Resolved (confirmed by a re-check): <span className="font-mono text-text">{report.other.resolved}</span> · Dismissed: <span className="font-mono text-text">{report.other.dismissed}</span> · Marked fixed:{" "}
            <span className="font-mono text-text">{report.other.fixed}</span> · Reopened: <span className="font-mono text-text">{report.other.reopened}</span>. None of these count in the open findings.
          </p>
          {report.ignored && report.ignored.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <h3 className="text-body font-medium">Ignored findings and why</h3>
              <ul className="flex flex-col gap-1 text-callout text-muted">
                {report.ignored.map((f) => (
                  <li key={`${f.file}:${f.line}:${f.title}`}>
                    <span className="text-text">{f.title}</span> · <span className="font-mono">{f.file}:{f.line}</span> · {(f.reason ?? "ignore").replace("_", " ")}
                    {f.note ? `: ${f.note}` : ""}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {report.baseline && (
            <p className="text-callout text-muted">
              New since the baseline ({report.baseline.count} known when it was set{report.baseline.commit ? ` at ${report.baseline.commit}` : ""}):{" "}
              <span className="font-mono text-text">{report.baseline.newSinceBaseline}</span> open.
            </p>
          )}
        </Panel>
      </div>

      <div className="grid gap-5 xl:grid-cols-2">
        <Panel id="files-title" title="Files with the most findings">
          {report.topFiles.length === 0 ? (
            <p className="text-body text-muted">No open findings to rank.</p>
          ) : (
            <table className="w-full text-body">
              <caption className="sr-only">Top files by findings</caption>
              <thead>
                <tr className="text-left text-caption tracking-[.06em] text-dim uppercase">
                  <th scope="col" className="pb-2 font-medium">File</th>
                  <th scope="col" className="pb-2 text-right font-medium">Findings</th>
                  <th scope="col" className="pb-2 text-right font-medium">Risk</th>
                </tr>
              </thead>
              <tbody>
                {report.topFiles.map((f) => (
                  <tr key={f.path} className="border-t border-hover">
                    <td className="max-w-0 truncate py-2 font-mono text-callout" title={f.path}>{f.path}</td>
                    <td className="py-2 text-right font-mono">{f.total}</td>
                    <td className="py-2 text-right font-mono text-muted">{f.risk}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>

        <Panel id="fix-title" title="Fix activity">
          <dl className="grid grid-cols-3 gap-2 sm:grid-cols-6">
            {([["Suggested", report.fixes.suggested], ["PR opened", report.fixes.prOpened], ["Merged", report.fixes.merged], ["Reverted", report.fixes.reverted], ["Closed", report.fixes.closed], ["Discarded", report.fixes.discarded]] as const).map(([label, n]) => (
              <div key={label} className="flex flex-col-reverse gap-1.5 rounded-sm border border-border px-2.5 py-2">
                <dt className="text-caption leading-none text-dim">{label}</dt>
                <dd className="font-mono text-title-3 leading-none">{n}</dd>
              </div>
            ))}
          </dl>
          {report.fixes.revertOpen > 0 && <p className="text-callout text-muted">{report.fixes.revertOpen} merged {report.fixes.revertOpen === 1 ? "fix has" : "fixes have"} an open revert pull request: not Reverted until GitHub confirms it was merged.</p>}
          {report.fixes.items.length > 0 && (
            <ul aria-label="Fixes" className="flex flex-col divide-y divide-hover text-callout">
              {report.fixes.items.slice(0, 8).map((x, i) => (
                <li key={i} className="flex items-center gap-2 py-1.5">
                  <span className="min-w-0 flex-1 truncate" title={x.title}>{x.title}</span>
                  <FixChip status={x.status === "suggested" ? "proposed" : (x.status as "approved")} />
                  <span className="w-16 shrink-0 text-right font-mono text-dim">{x.prNumber ? `#${x.prNumber}` : ""}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      <Panel id="timing-title" title="Timings">
        <p className="flex flex-wrap gap-x-6 gap-y-1 font-mono text-callout text-muted">
          <span>total {duration(report.timings.totalSec)}</span>
          <span>waited in the queue {duration(report.timings.waitedSec)}</span>
          {Object.entries(report.timings.stages).map(([name, sec]) => (
            <span key={name}>
              {ENGINE_LABEL[name as keyof typeof ENGINE_LABEL]} {duration(Math.round(sec))}
            </span>
          ))}
        </p>
      </Panel>

      <Panel id="notreviewed-title" title="Not reviewed" aside={!report.notReviewed.complete && <Badge tone="warning">Incomplete</Badge>}>
        {report.notReviewed.complete ? (
          <p className="text-body text-muted">Every stage finished and every selected file was reviewed.</p>
        ) : (
          <>
            {report.notReviewed.items.map((item) => (
              <div key={item.kind} className="flex flex-col gap-1 text-body">
                <p>
                  <span className="font-medium">{item.label}:</span> <span className="font-mono">{item.count}</span>
                </p>
                {item.files.length > 0 && <p className="font-mono text-callout break-all text-dim">{item.files.slice(0, 12).join(", ")}{item.files.length > 12 ? ` and ${item.files.length - 12} more` : ""}</p>}
              </div>
            ))}
            {report.notReviewed.stages.map((st) => (
              <p key={st.engine} className="text-body">
                <span className="font-medium">{st.label}:</span> {st.status}
                {st.message ? ` — ${st.message}` : ""}
              </p>
            ))}
          </>
        )}
        {report.rules && (
          <p className="text-callout text-muted">
            Deterministic rules ran over {report.rules.files} files and added {report.rules.findings} {report.rules.findings === 1 ? "finding" : "findings"}. They cover only {report.rules.rules} common patterns, so no hit is not a clean result.
          </p>
        )}
      </Panel>

      <Panel
        id="findings-title"
        title="All findings"
        aside={
          <label className="flex h-8 w-64 max-w-full items-center gap-2 rounded-field border border-border bg-bg px-2.5 focus-within:border-focus print:hidden">
            <Search size={14} className="shrink-0 text-dim" aria-hidden />
            <input value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter findings" placeholder="Filter findings" className="min-w-0 flex-1 bg-transparent text-body outline-none placeholder:text-dim" />
          </label>
        }
      >
        {c.open === null ? (
          <EmptyState icon={CircleAlert} title="No findings to list" description="No engine produced results in this scan." className="py-8" />
        ) : findings.length === 0 ? (
          <p className="py-4 text-center text-body text-muted">{report.findings.length === 0 ? "No open findings." : "No findings match the filter."}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-body">
              <caption className="sr-only">Open findings, most severe first</caption>
              <thead>
                <tr className="text-left text-caption tracking-[.06em] text-dim uppercase">
                  <th scope="col" className="pb-2 font-medium">Severity</th>
                  <th scope="col" className="pb-2 font-medium">Finding</th>
                  <th scope="col" className="pb-2 font-medium">Engine</th>
                  <th scope="col" className="pb-2 font-medium">Evidence</th>
                  <th scope="col" className="pb-2 font-medium">Location</th>
                </tr>
              </thead>
              <tbody>
                {findings.map((f) => (
                  <tr key={f.id} className="border-t border-hover align-top">
                    <td className="py-2 pr-3"><SeverityBadge severity={f.severity} /></td>
                    <td className="py-2 pr-3">
                      {f.title}
                      {!!f.corroboratedBy?.length && <span className="block text-callout text-muted">Also matched by rule <span className="font-mono">{f.corroboratedBy.join(", ")}</span></span>}
                    </td>
                    <td className="py-2 pr-3"><EngineBadge engine={f.engine} /></td>
                    <td className="py-2 pr-3"><EvidenceBadge evidence={TIER_EVIDENCE[f.tier]} /></td>
                    <td className="py-2 font-mono text-callout text-muted">{f.file}:{f.line}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {c.open !== null && c.open > report.findingsShown && <p className="text-callout text-dim">Showing the {report.findingsShown} most severe of {c.open} open findings. The full list is in the export.</p>}
      </Panel>
      <p className="text-caption text-dim">Secrets are masked and proof-of-concept text is not reproduced. Findings marked AI suggestion are the analysis engine&apos;s opinion: verify them. Only Validated findings were proven in the sandbox.</p>
    </div>
  );
}

function ReportSkeleton() {
  return (
    <div className="flex flex-col gap-5 px-4 py-6 sm:px-10 sm:py-7" role="status" aria-busy="true" aria-label="Loading report">
      <Skeleton className="h-3 w-40" />
      <Skeleton className="h-6 w-72" />
      <div className="grid gap-3 xl:grid-cols-[400px_minmax(0,1fr)]">
        <Skeleton className="h-44 rounded-md" />
        <Skeleton className="h-44 rounded-md" />
      </div>
      <Skeleton className="h-64 rounded-md" />
    </div>
  );
}
