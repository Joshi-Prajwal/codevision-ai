"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRight, Copy, Download, ExternalLink, Info, Mail, ShieldCheck } from "lucide-react";
import {
  Button,
  CheckIn,
  EmptyState,
  ErrorState,
  EvidenceBadge,
  Modal,
  ProgressBar,
  SeverityBadge,
  Skeleton,
  SourceTag,
  StatusPill,
  evidenceMeta,
  severityMeta,
  statusTone,
} from "@/components/ui";
import * as api from "@/services/api";
import { formatCount } from "@/lib/format";
import { isActive, stageProgress } from "@/lib/queue";
import { SEVERITIES, categoryOf, tierCounts } from "@/lib/security";
import type { Evidence, ScanJob, SecurityReportData, SecurityRow } from "@/lib/types";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";
import { ProofOfConcept, locationOf, useOpenFinding } from "./shared";

/** Share of the security engine's results visible while a scan is running (1 when done). */
function securityShare(job: ScanJob | undefined): number {
  if (!job || job.status === "done" || job.status === "failed" || job.status === "cancelled") return 1;
  if (!isActive(job) || !job.engines.includes("security")) return 0;
  if (job.status === "validating") return 1;
  return job.status === "security" ? stageProgress(job) : 0;
}

const TIERS: Evidence[] = ["validated", "ai", "deterministic"];

export function SecurityReport({ repoId }: { repoId: string }) {
  const router = useRouter();
  const repo = useApp((s) => s.repos.find((r) => r.id === repoId));
  const reposStatus = useApp((s) => s.reposStatus);
  const job = useApp((s) => s.queue.findLast((j) => j.repoId === repoId));
  const setActiveRepo = useApp((s) => s.setActiveRepo);
  const [report, setReport] = useState<SecurityReportData | null>(null);
  const [error, setError] = useState(false);
  const [errorText, setErrorText] = useState(""); // live: the API's own reason (e.g. the security scan never ran)
  const [draftOpen, setDraftOpen] = useState(false);
  const openFinding = useOpenFinding();

  const done = job?.status === "done";
  useEffect(() => {
    if (!repo) return;
    let live = true;
    api
      .getSecurityReport(repoId)
      .then((r) => live && (setReport(r), setError(false)))
      .catch((e: unknown) => live && (setError(true), setErrorText(LIVE && e instanceof Error ? e.message : "")));
    return () => {
      live = false;
    };
  }, [repoId, repo, done]);

  const share = securityShare(job);
  const running = share < 1;
  const data = report?.repo.id === repoId ? report : null;
  // Mid-scan: findings appear as the security engine reports them.
  const rows = useMemo(() => (data ? data.rows.slice(0, Math.floor(data.rows.length * share)) : []), [data, share]);
  const tiers = tierCounts(rows);

  if (!repo) {
    if (reposStatus === "ready")
      return (
        <div className="p-10">
          <ErrorState title="Repository not found" description="It may have been removed from CodeVision." />
          <div className="flex justify-center">
            <Link href="/security" className="rounded-xs text-body text-link hover:underline">
              Back to Security Center
            </Link>
          </div>
        </div>
      );
    return <ReportSkeleton />;
  }

  const toWorkspace = () => {
    setActiveRepo(repoId);
    router.push("/workspace");
  };
  const pasted = repo.source === "pasted";

  return (
    <div className="flex min-h-full flex-col gap-5 px-4 py-6 sm:px-10 sm:py-7 print:gap-4 print:p-0">
      <header className="flex flex-wrap items-end justify-between gap-5">
        <div className="flex min-w-0 flex-col gap-2.5">
          <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-callout leading-none text-dim print:hidden">
            <Link href="/security" className="rounded-xs transition-colors hover:text-text">
              Security
            </Link>
            <span aria-hidden>/</span>
            <span aria-current="page" className="text-muted">
              Reports
            </span>
          </nav>
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
            <h1 className="text-title-1 leading-tight font-semibold tracking-[-0.01em]">Security Report</h1>
            <span className="truncate font-mono text-body text-muted">{repo.fullName}</span>
            <span className="flex items-center gap-1.5">
              <SourceTag source={repo.source} size="md" />
              <span className="rounded-xs border border-border px-1.75 py-1 text-caption leading-none text-muted">
                {repo.isPrivate ? "private repo" : "public repo"}
              </span>
            </span>
          </div>
          {data ? (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-body text-muted">
              <span>
                Scanned <span className="font-mono text-text">{data.commit}</span> on <span className="font-mono">{data.branch}</span>
              </span>
              <span className="text-border" aria-hidden>·</span>
              <span>{formatCount(data.filesScanned)} files</span>
              <span className="text-border" aria-hidden>·</span>
              <span>
                session <span className="font-mono">{data.sessionId}</span>
              </span>
              <span className="text-border" aria-hidden>·</span>
              <span className={tiers.validated ? "text-text" : undefined}>
                {rows.length === 0
                  ? running
                    ? "security engine still running"
                    : "no open findings"
                  : `${tiers.validated} of ${rows.length} ${rows.length === 1 ? "finding" : "findings"} validated in sandbox`}
              </span>
            </p>
          ) : (
            <Skeleton className="h-3.5 w-96 max-w-full" />
          )}
        </div>
        <div className="flex shrink-0 gap-2.5 max-sm:w-full max-sm:flex-col print:hidden">
          <Button variant="outline" icon={Download} disabled={!data || running} onClick={() => window.print()} className="max-sm:w-full">
            Download PDF
          </Button>
          <Button variant="primary" onClick={toWorkspace} className="max-sm:w-full">
            Open in workspace
          </Button>
        </div>
      </header>

      {running && job && (
        <div role="status" className="flex animate-rise flex-col gap-2 rounded-md border border-border bg-surface px-4 py-3 print:hidden">
          <p className="flex flex-wrap items-center gap-2.5 text-callout text-muted">
            <StatusPill status={job.status} />
            {job.status === "queued" ? "Waiting in the queue — the security engine hasn't started." : `Scan in progress · ${Math.floor(job.progress)}% — showing findings reported so far.`}
          </p>
          <ProgressBar value={job.progress} size={3} tone={statusTone(job.status)} label="Scan progress" className="max-w-md" />
        </div>
      )}

      {error ? (
        <ErrorState
          title={errorText ? "No security report yet" : "Couldn't load the security report"}
          description={errorText || "Check your connection and try again."}
          onRetry={() => api.getSecurityReport(repoId).then((r) => (setReport(r), setError(false)), () => setError(true))}
          className="rounded-md border border-border bg-surface"
        />
      ) : !data ? (
        <ReportSkeleton bodyOnly />
      ) : (
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_320px] print:block">
          {/* Findings */}
          <div className="flex min-w-0 flex-col gap-4">
            {rows.length === 0 ? (
              running ? (
                <EmptyState icon={ShieldCheck} title="No security findings yet" description="The security engine is still working through this repository." className="rounded-md border border-dashed border-border-strong" />
              ) : (
                <EmptyState
                  icon={ShieldCheck}
                  title="No security issues — clean scan ✓"
                  description={`The security engine found nothing open in ${repo.name} at ${data.commit}.`}
                  className="rounded-md border border-border bg-surface [&_svg]:text-success"
                />
              )
            ) : (
              rows.map((r, i) => <FindingCard key={r.finding.id} row={r} runtime={data.runtime} index={i} onOpen={() => openFinding(r.finding)} />)
            )}
          </div>

          {/* Summary + disclosure */}
          <aside className="flex flex-col gap-4 max-lg:-order-1 print:mt-4 print:break-inside-avoid">
            <section aria-labelledby="summary-title" className="animate-rise rounded-md border border-border bg-surface p-4">
              <h2 id="summary-title" className="mb-3 text-body font-semibold">
                Summary
              </h2>
              <ul className="flex flex-col gap-2">
                {SEVERITIES.filter((s) => s !== "info").map((s) => (
                  <li key={s} className="flex items-center gap-2 text-body text-muted">
                    <span className={cn("size-1.75 rounded-full", severityMeta[s].dot)} aria-hidden />
                    {severityMeta[s].label}
                    <span className="ml-auto font-mono text-text">{rows.filter((r) => r.finding.severity === s).length}</span>
                  </li>
                ))}
              </ul>
              <div className="my-3 h-px bg-border" />
              <ul className="flex flex-col gap-2" aria-label="By evidence tier">
                {TIERS.map((t) => (
                  <li key={t} className="flex items-center gap-2" title={evidenceMeta[t].hint}>
                    <EvidenceBadge evidence={t} />
                    <span className="ml-auto font-mono text-body">{tiers[t]}</span>
                  </li>
                ))}
              </ul>
            </section>

            {pasted && (
              <section aria-labelledby="disclosure-title" style={{ animationDelay: "80ms" }} className="animate-rise rounded-md border border-border bg-surface p-4 print:hidden">
                <h2 id="disclosure-title" className="flex items-center gap-2 text-body font-semibold">
                  <Info size={15} className="text-info" aria-hidden />
                  Responsible disclosure
                </h2>
                <p className="mt-2 text-callout leading-relaxed text-muted">
                  You don&apos;t maintain this repository. Report privately to the maintainers before sharing any details, and don&apos;t open a public issue.
                </p>
                <ol className="mt-3 flex flex-col gap-2.5 text-callout leading-snug">
                  <li className="grid grid-cols-[16px_1fr] gap-2">
                    <span className="font-mono text-dim">1</span>
                    <span>
                      Check <span className="font-mono">SECURITY.md</span> for a contact.{" "}
                      {data.securityContact ? (
                        <>
                          Found: <span className="font-mono font-medium">{data.securityContact}</span>
                        </>
                      ) : (
                        <span className="text-muted">{data.hasSecurityPolicy ? "It lists no email address." : "This repository doesn't have one."}</span>
                      )}
                    </span>
                  </li>
                  <li className="grid grid-cols-[16px_1fr] gap-2">
                    <span className="font-mono text-dim">2</span>
                    <span>
                      Or use{" "}
                      <a href={`${repo.url}/security/advisories/new`} target="_blank" rel="noopener noreferrer" className="rounded-xs text-link hover:underline">
                        GitHub private vulnerability{" "}
                        <span className="whitespace-nowrap">
                          reporting
                          <ExternalLink size={11} className="ml-1 inline" aria-hidden />
                        </span>
                        <span className="sr-only"> (opens in a new tab)</span>
                      </a>
                      .
                    </span>
                  </li>
                  <li className="grid grid-cols-[16px_1fr] gap-2">
                    <span className="font-mono text-dim">3</span>
                    <span>Allow 90 days for a fix before public disclosure.</span>
                  </li>
                </ol>
                <Button variant="secondary" icon={Mail} disabled={rows.length === 0} onClick={() => setDraftOpen(true)} className="mt-4 w-full">
                  Draft private report
                </Button>
              </section>
            )}
          </aside>
        </div>
      )}

      {data && pasted && <DisclosureDraft open={draftOpen} onClose={() => setDraftOpen(false)} report={data} rows={rows} />}
    </div>
  );
}

function FindingCard({ row, runtime, index, onOpen }: { row: SecurityRow; runtime: string; index: number; onOpen: () => void }) {
  const f = row.finding;
  const artifact = f.evidence === "validated" ? f.validation?.artifact : undefined;
  const fixHref = f.fix?.status === "proposed" ? `/workspace/fix/${f.id}` : null;
  return (
    <article
      aria-labelledby={`${f.id}-title`}
      style={{ animationDelay: `${Math.min(index, 8) * 60}ms` }}
      className="flex animate-rise flex-col gap-3.5 rounded-md border border-border bg-surface p-5 print:break-inside-avoid"
    >
      <div className="flex flex-wrap items-center gap-2.5">
        <SeverityBadge severity={f.severity} />
        {f.cvss !== undefined && <span className="font-mono text-callout font-medium">CVSS {f.cvss.toFixed(1)}</span>}
        {f.cwe && <span className="font-mono text-callout text-dim">{f.cwe}</span>}
        <span className="text-callout text-dim">· {categoryOf(f)}</span>
        <EvidenceBadge evidence={f.evidence} className="ml-auto" />
      </div>
      <div className="flex flex-col gap-1">
        <h3 id={`${f.id}-title`} className="text-title-3 leading-snug font-semibold">
          {f.title}
        </h3>
        <button type="button" onClick={onOpen} className="w-fit rounded-xs font-mono text-callout text-muted hover:text-link" title="Open in workspace">
          {f.filePath}
          {row.line && <span className="text-dim">:{row.line}</span>}
          <span className="sr-only"> — open in workspace</span>
        </button>
      </div>

      <div className="grid gap-x-6 gap-y-1 sm:grid-cols-[120px_minmax(0,1fr)]">
        <h4 className="text-callout text-dim sm:pt-0.5">Why it matters</h4>
        <p className="text-body leading-relaxed text-pretty">{f.explanation.impact || f.explanation.why || f.message}</p>
      </div>

      <div className="flex flex-col gap-1.5">
        {artifact ? (
          <ProofOfConcept artifact={artifact} runtime={runtime} sandboxId={f.validation?.sandboxId} />
        ) : (
          <p className="rounded-md border border-dashed border-border-strong px-3.5 py-2.5 text-callout leading-relaxed text-muted">
            <span className="font-medium text-text">No proof of concept yet.</span> {evidenceMeta[f.evidence].hint} Nothing is marked Validated until a proof-of-concept runs in the sandbox.
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        {fixHref ? (
          <Link href={fixHref} className="flex shrink-0 items-center gap-1.5 rounded-xs text-body font-medium text-link hover:underline print:hidden">
            How to fix
            <ArrowRight size={13} aria-hidden />
            <span className="sr-only"> — review the suggested diff</span>
          </Link>
        ) : (
          <button type="button" onClick={onOpen} className="flex shrink-0 items-center gap-1.5 rounded-xs text-body font-medium text-link hover:underline print:hidden">
            How to fix
            <ArrowRight size={13} aria-hidden />
            <span className="sr-only"> — open in workspace</span>
          </button>
        )}
        <span className="hidden text-body font-medium print:inline">How to fix:</span>
        <span className="text-body text-muted">{f.explanation.howToFix}</span>
      </div>
    </article>
  );
}

/**
 * Private report for the maintainers. It describes impact, location and remediation;
 * exploit payloads stay out — they're offered on request, never published (rule 6).
 */
function DisclosureDraft({ open, onClose, report, rows }: { open: boolean; onClose: () => void; report: SecurityReportData; rows: SecurityRow[] }) {
  const [copied, setCopied] = useState(false);
  const text = [
    `Subject: Private security report — ${report.repo.fullName}`,
    "",
    `Hello ${report.repo.owner} maintainers,`,
    "",
    `While reviewing ${report.repo.fullName} at commit ${report.commit} (source code only, in an isolated sandbox — no deployed system was tested), I found ${rows.length} potential security ${rows.length === 1 ? "issue" : "issues"}. I'm reporting them privately so you can fix them before anything is public.`,
    "",
    ...rows.flatMap((r, i) => [
      `${i + 1}. ${r.finding.title} (${severityMeta[r.finding.severity].label}${r.finding.cvss !== undefined ? `, CVSS ${r.finding.cvss.toFixed(1)}` : ""}${r.finding.cwe ? `, ${r.finding.cwe}` : ""})`,
      `   Location: ${locationOf(r)}`,
      `   Impact: ${r.finding.explanation.impact || r.finding.message}`,
      `   Suggested fix: ${r.finding.explanation.howToFix}`,
      `   Evidence: ${evidenceMeta[r.finding.evidence].label}${r.finding.evidence === "validated" ? " — reproduced in a sandbox; proof-of-concept available on request" : ""}`,
      "",
    ]),
    "I'll keep these details private for 90 days, or until a fix is released — whichever comes first. Happy to help verify a patch.",
    "",
    "Thanks,",
  ].join("\n");
  const copy = async () => {
    await navigator.clipboard?.writeText(text).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      width={640}
      title="Draft private report"
      description={report.securityContact ? `Send to ${report.securityContact}, or paste into GitHub private vulnerability reporting.` : "Paste into GitHub private vulnerability reporting."}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Button variant="primary" icon={copied ? CheckIn : Copy} onClick={copy}>
            {copied ? "Copied" : "Copy draft"}
          </Button>
        </>
      }
    >
      <textarea
        readOnly
        value={text}
        aria-label="Report draft"
        rows={16}
        className="w-full resize-y rounded-field border border-border bg-bg p-3 font-mono text-callout leading-5 text-text outline-none focus-visible:border-focus"
      />
      <p className="mt-2 text-callout text-muted">Nothing is sent from CodeVision — copy it and send it yourself. Exploit payloads are left out on purpose.</p>
    </Modal>
  );
}

function ReportSkeleton({ bodyOnly }: { bodyOnly?: boolean }) {
  return (
    <div className={cn("flex flex-col gap-5", !bodyOnly && "px-4 py-6 sm:px-10 sm:py-7")} role="status" aria-busy="true" aria-label="Loading security report">
      {!bodyOnly && (
        <div className="flex flex-col gap-3">
          <Skeleton className="h-3 w-32" />
          <Skeleton className="h-6 w-96 max-w-full" />
          <Skeleton className="h-3 w-80 max-w-full" />
        </div>
      )}
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="flex flex-col gap-4">
          {Array.from({ length: 3 }, (_, i) => (
            <Skeleton key={i} className="h-56 rounded-md" />
          ))}
        </div>
        <Skeleton className="h-64 rounded-md" />
      </div>
    </div>
  );
}
