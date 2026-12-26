"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRight, Bug, CircleCheck, Cloud, FileCode2, FileText, GitBranch, GitCommitHorizontal, Hourglass, Layers, RotateCw, ShieldAlert, Sparkles } from "lucide-react";
import { Badge, Button, EmptyState, ErrorState, LanguageTag, ProgressRing, Skeleton, SourceTag, StatusPill, statusTone, toast } from "@/components/ui";
import * as api from "@/services/api";
import { formatCount, timeAgo } from "@/lib/format";
import { countsCaption } from "@/lib/overview";
import { isActive, stageProgress } from "@/lib/queue";
import type { FindingGroup, RiskyFile, ScanJob, ScanOverview } from "@/lib/types";
import { useApp } from "@/store/app";
import { useWorkspace } from "@/store/workspace";
import { CountTile, HealthCard, LanguagesPanel, RiskyFiles, SeverityDistribution } from "./panels";
import { BaselinePanel, ResolvedPanel } from "./ExtraPanels";
import { RevertPanel } from "./RevertPanel";
import { RescanDialog, useScanOptions } from "@/components/repos/EngineChoice";
import { ModePrompt, NOT_RESPONDING, RepoModeSettings } from "@/components/repos/ModeChoice";
import { ThreatModelSettings } from "@/components/repos/ThreatModelSettings";

const duration = (sec: number) => (sec >= 60 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${sec}s`);

type Phase = "complete" | "running" | "queued" | "waiting" | "failed" | "cancelled";

const steps = (n: number) => `${n} ${n === 1 ? "step" : "steps"}`;

function phaseOf(job: ScanJob | undefined): Phase {
  if (!job || job.status === "done") return "complete";
  if (job.status === "waiting_local") return "waiting";
  if (job.status === "failed") return "failed";
  if (job.status === "cancelled") return "cancelled";
  if (job.status === "queued") return "queued";
  return "running";
}

/** How much of each result group is visible while a scan is still running. */
function revealed(job: ScanJob | undefined, group: FindingGroup): number {
  if (!job || job.status === "done") return 1;
  if (!isActive(job)) return 0;
  const p = stageProgress(job);
  const engine = group === "security" ? "security" : "review";
  if (!job.engines.includes(engine)) return 0;
  if (job.status === "validating") return 1;
  if (engine === "review") return job.status === "reviewing" ? p : job.status === "security" ? 1 : 0;
  return job.status === "security" ? p : 0;
}

/** Held until the local model answers. Retry starts the scan again; in Hybrid, Run in Cloud does so in the cloud, for this scan only. */
function WaitingForLocal({ job }: { job: ScanJob }) {
  const resumeJob = useApp((s) => s.resumeJob);
  const [busy, setBusy] = useState<"retry" | "cloud" | null>(null);
  const resume = async (cloud: boolean) => {
    setBusy(cloud ? "cloud" : "retry");
    try {
      await resumeJob(job.id, cloud);
    } catch (e) {
      toast("The scan is still waiting", { tone: "error", description: e instanceof Error ? e.message : undefined });
    } finally {
      setBusy(null);
    }
  };
  return (
    <section aria-labelledby="local-wait-title" className="flex flex-wrap items-center justify-between gap-4 rounded-md border border-border bg-surface px-5 py-4 print:hidden">
      <div className="flex min-w-0 items-start gap-3">
        <Hourglass size={16} className="mt-0.5 shrink-0 text-muted" aria-hidden />
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id="local-wait-title" className="text-body font-semibold">
            Waiting for local model
          </h2>
          <p className="text-callout leading-snug text-muted">
            {NOT_RESPONDING} Nothing was sent to the cloud.
            {job.routing?.mode === "hybrid" && " Run in Cloud uses the cloud for this scan only, and it is recorded."}
          </p>
        </div>
      </div>
      <div className="flex shrink-0 gap-2.5 max-sm:w-full max-sm:flex-col">
        <Button variant="primary" icon={RotateCw} loading={busy === "retry"} disabled={busy !== null} onClick={() => void resume(false)}>
          Retry
        </Button>
        {job.routing?.mode === "hybrid" && (
          <Button icon={Cloud} loading={busy === "cloud"} disabled={busy !== null} onClick={() => void resume(true)}>
            Run in Cloud
          </Button>
        )}
      </div>
    </section>
  );
}

const stageLabel: Partial<Record<ScanJob["status"], string>> = {
  cloning: "Cloning the repository",
  reviewing: "Review engine running",
  security: "Security engine running",
  validating: "Validating findings in the sandbox",
};

export function ScanOverviewPage({ repoId }: { repoId: string }) {
  const router = useRouter();
  const repo = useApp((s) => s.repos.find((r) => r.id === repoId));
  const reposStatus = useApp((s) => s.reposStatus);
  const queue = useApp((s) => s.queue);
  const setActiveRepo = useApp((s) => s.setActiveRepo);
  const openFile = useWorkspace((s) => s.openFile);
  const setPanel = useApp((s) => s.setPanel);
  const rescan = useApp((s) => s.rescan);
  const setRepoMode = useApp((s) => s.setRepoMode);
  const scanOptions = useScanOptions();
  const [rescanAsk, setRescanAsk] = useState<{ full: boolean } | null>(null);

  const job = queue.findLast((j) => j.repoId === repoId);
  const phase = phaseOf(job);
  const [overview, setOverview] = useState<{ repoId: string; data: ScanOverview } | null>(null);
  const [loadError, setLoadError] = useState(false);

  useEffect(() => {
    if (repo) setActiveRepo(repo.id);
  }, [repo, setActiveRepo]);

  const ready = Boolean(repo);
  const done = phase === "complete";
  useEffect(() => {
    if (!ready) return;
    let live = true;
    api
      .getScanOverview(repoId)
      .then((data) => live && setOverview({ repoId, data }))
      .catch(() => live && setLoadError(true));
    return () => {
      live = false;
    };
  }, [repoId, ready, done]);

  const data = overview?.repoId === repoId ? overview.data : null;
  const reload = () => {
    api.getScanOverview(repoId).then((d) => setOverview({ repoId, data: d })).catch(() => setLoadError(true));
  };

  const toWorkspace = () => {
    setActiveRepo(repoId);
    router.push("/workspace");
  };
  const toFindings = () => {
    useWorkspace.setState({ aiTab: "findings" });
    setPanel("ai", true);
    toWorkspace();
  };
  const openRisky = (f: RiskyFile) => {
    openFile(repoId, f.path);
    useWorkspace.setState({ selectedFindingId: f.firstFindingId, aiTab: "findings" });
    setPanel("ai", true);
    toWorkspace();
  };

  if (!repo) {
    if (reposStatus === "ready") {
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
    }
    return <OverviewSkeleton />;
  }

  // Partial results while scanning: counts fill in per engine stage.
  // Live: a group whose engine didn't run (or failed) has no count at all, never "none found".
  const notRun = (g: FindingGroup) => {
    if (!LIVE || !data?.stages) return null;
    const s = g === "security" ? data.stages.security : data.stages.review;
    if (s === "done" || s === "partial") return null;
    const what = g === "security" ? "security scan" : "code review";
    return s === "failed" ? `${what} failed` : s === "skipped" ? `${what} didn't run` : `${what} wasn't run`;
  };
  const part = (g: FindingGroup) => {
    if (notRun(g)) return null;
    const r = revealed(job, g);
    return data && r > 0 ? Math.round(data.groups[g].total * r) : null;
  };
  const running = phase === "running" || phase === "queued";
  const waiting = (g: FindingGroup) =>
    !job?.engines.includes(g === "security" ? "security" : "review")
      ? "engine not selected"
      : g === "security"
        ? "waiting for security engine"
        : "waiting for review engine";
  const caption = (g: FindingGroup) => {
    if (!data) return "loading…";
    if (notRun(g)) return notRun(g)!;
    const r = revealed(job, g);
    if (r === 0) return waiting(g);
    if (r < 1) return `${Math.round(r * 100)}% analysed`;
    return countsCaption(data.groups[g].counts);
  };
  const position = job?.status === "queued" ? queue.filter((j) => j.status === "queued").indexOf(job) + 1 : 0;

  return (
    <div className="flex min-h-full flex-col gap-6 px-4 py-6 sm:px-10 sm:py-7 print:px-0 print:py-0">
      {/* Header */}
      <header className="flex flex-wrap items-end justify-between gap-6">
        <div className="flex min-w-0 flex-col gap-2.5">
          <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-callout leading-none text-dim print:hidden">
            <Link href="/home" className="rounded-xs transition-colors hover:text-text">
              Repositories
            </Link>
            <span aria-hidden>/</span>
            <span aria-current="page" className="text-muted">
              Scan overview
            </span>
          </nav>
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <h1 className="truncate font-mono text-title-1 leading-tight font-semibold tracking-[-0.01em]">
              <span className="font-normal text-muted">{repo.owner}/</span>
              {repo.name}
            </h1>
            <SourceTag source={repo.source} size="md" />
          </div>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 font-mono text-callout leading-none text-muted">
            <span className="flex items-center gap-1.5">
              <GitBranch size={13} aria-hidden />
              {job?.branch ?? data?.branch ?? repo.defaultBranch}
            </span>
            <span className="text-border" aria-hidden>·</span>
            <span className="flex items-center gap-1.5">
              <GitCommitHorizontal size={13} aria-hidden />
              {job?.commit ?? data?.commit ?? repo.commit}
            </span>
            <span className="text-border" aria-hidden>·</span>
            <LanguageTag language={repo.language} className="text-callout" />
            <span className="text-border" aria-hidden>·</span>
            {phase === "complete" ? (
              <>
                <span className="flex items-center gap-1.5 font-sans text-success">
                  <CircleCheck size={13} aria-hidden />
                  Scan complete
                </span>
                {data ? (
                  <span className="text-dim">
                    {timeAgo(job?.finishedAt ?? data.finishedAt)} · {duration(data.durationSec)} · {formatCount(data.filesScanned)} files
                  </span>
                ) : (
                  <Skeleton className="h-3 w-40" />
                )}
              </>
            ) : job ? (
              <span role="status" className="flex items-center gap-2.5 font-sans">
                <StatusPill status={job.status} />
                {running && (
                  <span className="text-dim">
                    {phase === "queued" ? `Waiting in queue · position ${position}` : `${stageLabel[job.status]} · ${Math.floor(job.progress)}%`}
                  </span>
                )}
              </span>
            ) : null}
          </div>
          {phase === "running" && job && (
            <ProgressRing value={job.progress} tone={statusTone(job.status)} label="Scan progress" className="mt-1" />
          )}
          {phase === "complete" && job?.mode && (
            <p className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-callout text-muted">
              <Badge tone="neutral">{job.mode.label}</Badge>
              {job.mode.securityFull && <span>The security engine always scans everything.</span>}
              {job.mode.reason && <span>Full scan because {job.mode.reason}.</span>}
            </p>
          )}
          {phase === "complete" && job?.routing && (
            <p className="text-callout text-muted">
              {job.routing.cloudOverride ? `This scan ran in Cloud because you chose Run in Cloud. ` : ""}
              Analysed locally: {steps(job.routing.local)}. Sent to the cloud as masked excerpts: {steps(job.routing.cloud)}.
            </p>
          )}
          {phase === "complete" && job?.verifier && (
            <p className="text-callout text-muted">
              {job.verifier.checked ? `Verifier: ${job.verifier.checked} ${job.verifier.checked === 1 ? "finding" : "findings"} checked, ${job.verifier.doubtful ?? 0} doubtful. Evidence tiers don't change. ` : ""}
              {job.verifier.message ?? ""}
            </p>
          )}
          {phase === "complete" && job?.rules?.status === "done" && (
            <p className="text-callout text-muted">
              Deterministic rules: {job.rules.findings} new {job.rules.findings === 1 ? "finding" : "findings"}
              {job.rules.covered ? `, ${job.rules.covered} confirming ${job.rules.corroborated ?? job.rules.covered} ${(job.rules.corroborated ?? job.rules.covered) === 1 ? "finding" : "findings"} an engine already reported (shown as "Confirmed by rule", counted once)` : ""}. They cover only {job.rules.rules} common patterns, so no hit is not a clean result.
            </p>
          )}
        </div>
        <div className="flex shrink-0 gap-2.5 max-sm:w-full max-sm:flex-col print:hidden">
          {phase === "complete" && (
            <>
              <Button variant="outline" icon={RotateCw} className="max-sm:w-full" onClick={() => setRescanAsk({ full: false })} title="Re-clone and review only the files changed since the last scan. The security engine, when chosen, scans everything.">
                Re-scan
              </Button>
              <Button variant="outline" icon={Layers} className="max-sm:w-full" onClick={() => setRescanAsk({ full: true })} title="Review every file again, not just the changed ones.">
                Full scan
              </Button>
            </>
          )}
          <Button variant="outline" icon={FileText} className="max-sm:w-full" disabled={phase !== "complete" || !data} onClick={() => router.push(`/reports/${repoId}`)}>
            Export report
          </Button>
          <Button variant="primary" iconRight={ArrowRight} className="max-sm:w-full" onClick={toWorkspace}>
            Open in Workspace
          </Button>
        </div>
      </header>

      {phase === "complete" && job?.security?.localContext && (
        <section aria-label="Security engine" className="flex items-start gap-3 rounded-md border border-border bg-surface px-5 py-4 print:hidden">
          <ShieldAlert size={16} className="mt-0.5 shrink-0 text-muted" aria-hidden />
          <p className="text-callout leading-snug text-muted">
            {job.security.message}. This scan ran Code Review and the rules only. No security result was produced, so this is not a clean result.
          </p>
        </section>
      )}
      {phase === "waiting" && job ? (
        <WaitingForLocal job={job} />
      ) : loadError ? (
        <ErrorState
          title="Couldn't load scan results"
          description="Check your connection and try again."
          onRetry={() => {
            setLoadError(false);
            api.getScanOverview(repoId).then((d) => setOverview({ repoId, data: d })).catch(() => setLoadError(true));
          }}
          className="rounded-md border border-border bg-surface"
        />
      ) : phase === "failed" ? (
        <ErrorState
          title="Scan failed"
          description={`The scan stopped: ${job?.error ?? "unknown error"}. Nothing was changed in the repository.`}
          onRetry={() => rescan(repoId)}
          details={`job ${job?.id} · ${job?.branch} @ ${job?.commit}`}
          className="rounded-md border border-border bg-surface"
        />
      ) : phase === "cancelled" ? (
        <EmptyState
          icon={RotateCw}
          title="Scan cancelled"
          description="This repository hasn't been scanned since the last scan was cancelled."
          action={
            <Button variant="primary" icon={RotateCw} onClick={() => rescan(repoId)}>
              Scan again
            </Button>
          }
          className="rounded-md border border-dashed border-border-strong"
        />
      ) : (
        <>
          {/* Health + counts band */}
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:h-44 xl:grid-cols-[400px_repeat(4,minmax(0,1fr))]">
            <div className="col-span-2 md:col-span-4 xl:col-span-1">
              <HealthCard
                health={done && data ? data.health : null}
                pending={running ? "Scored when the scan completes." : "Calculating…"}
              />
            </div>
            <CountTile
              icon={Bug}
              iconClass="text-warning"
              accentClass="bg-warning"
              label="Bugs"
              value={part("bugs")}
              unavailable={Boolean(notRun("bugs"))}
              caption={caption("bugs")}
              onOpen={toFindings}
              delay={40}
            />
            <CountTile
              icon={FileCode2}
              iconClass="text-sev-medium"
              accentClass="bg-sev-medium"
              label="Code smells"
              value={part("smells")}
              unavailable={Boolean(notRun("smells"))}
              caption={caption("smells")}
              onOpen={toFindings}
              delay={80}
            />
            <CountTile
              icon={ShieldAlert}
              iconClass="text-sev-critical"
              accentClass="bg-sev-critical"
              label="Security vulnerabilities"
              value={part("security")}
              unavailable={Boolean(notRun("security"))}
              caption={caption("security")}
              onOpen={toFindings}
              delay={120}
            />
            <CountTile
              icon={Sparkles}
              iconClass="text-ai"
              accentClass="bg-ai"
              label="Suggested fixes"
              value={data && (done || job?.status === "validating") ? data.suggestedFixes : null}
              caption={
                !data ? "loading…" : done || job?.status === "validating" ? (data.suggestedFixes ? "ready to review" : "none waiting for review") : "proposed after analysis"
              }
              onOpen={() => {
                setPanel("ai", true);
                toWorkspace();
              }}
              delay={160}
            />
          </div>

          {/* Files + distribution + languages */}
          <div className="grid min-h-0 flex-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_400px]">
            <RiskyFiles
              files={done && data ? data.topFiles : null}
              totalFiles={done && data ? data.filesWithFindings : null}
              onOpenFile={openRisky}
              onOpenAll={toFindings}
            />
            <div className="flex min-w-0 flex-col gap-3">
              <SeverityDistribution counts={done && data ? data.counts : null} total={done && data ? data.total : null} />
              <LanguagesPanel languages={data && job?.status !== "queued" && job?.status !== "cloning" ? data.languages : null} />
              {done && data?.resolved && <ResolvedPanel resolved={data.resolved} reopened={data.reopened} />}
              {done && data && <BaselinePanel repoId={repoId} baseline={data.baseline ?? null} onChange={reload} />}
            </div>
          </div>
        </>
      )}

      <RevertPanel repoId={repoId} repoName={repo.fullName} className="print:hidden" />
      <RepoModeSettings key={`${repo.privacyMode}-${repo.cloudFallback}-${repo.modeConfirmed}`} repo={repo} options={scanOptions} onSave={(m, f) => setRepoMode(repoId, m, f)} />
      <ThreatModelSettings repo={repo} />
      {repo.isPrivate && repo.modeConfirmed === false && <ModePrompt repo={repo} options={scanOptions} onSave={(m, f) => setRepoMode(repoId, m, f)} />}
      {rescanAsk && (
        <RescanDialog
          open
          onClose={() => setRescanAsk(null)}
          repo={repo}
          full={rescanAsk.full}
          lastEngines={job?.engines}
          onStart={(engines, mode) => rescan(repoId, rescanAsk.full, engines, mode)}
        />
      )}
    </div>
  );
}

function OverviewSkeleton() {
  return (
    <div className="flex flex-col gap-6 px-4 py-6 sm:px-10 sm:py-7" role="status" aria-busy="true" aria-label="Loading scan overview">
      <div className="flex flex-col gap-3">
        <Skeleton className="h-3 w-40" />
        <Skeleton className="h-6 w-72" />
        <Skeleton className="h-3 w-96 max-w-full" />
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:h-44 xl:grid-cols-[400px_repeat(4,minmax(0,1fr))]">
        <Skeleton className="col-span-2 h-44 rounded-md md:col-span-4 xl:col-span-1" />
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} className="h-44 rounded-md" />
        ))}
      </div>
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_400px]">
        <Skeleton className="h-80 rounded-md" />
        <Skeleton className="h-80 rounded-md" />
      </div>
    </div>
  );
}
