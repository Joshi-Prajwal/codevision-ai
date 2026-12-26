"use client";

import { useEffect, useRef, useState } from "react";
import { Check, CircleAlert, Clock, Copy, EyeOff, FolderPlus, GitPullRequest, Plus, RotateCw, ScrollText, type LucideIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { Button, CheckIn, EmptyState, ErrorState, Skeleton, toast } from "@/components/ui";
import * as api from "@/services/api";
import { errorDetails, type ApiErrorInfo } from "@/lib/errors";
import { formatCount } from "@/lib/format";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";
import { saveSettings } from "@/lib/settings/save";
import { useSettings } from "@/store/settings";
import { useWorkspace } from "@/store/workspace";

// Shared empty / loading / error states (design 18a–18f). Pages compose these rather than
// drawing their own, so every screen speaks the same way.

const duration = (sec: number) => (sec >= 60 ? `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s` : `${sec}s`);

/** Screen-reader announcement + label for a skeleton region (no spinners anywhere). Positioned, so its absolute label stays inside it, not outside a clipped panel (where it made the page scroll). */
export function LoadingRegion({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <div role="status" aria-live="polite" aria-busy="true" className={cn("relative", className)}>
      <span className="sr-only">{label}</span>
      {children}
    </div>
  );
}

/** Placeholder while the code editor (Monaco) loads. */
export function EditorSkeleton() {
  return (
    <div className="flex h-full flex-col gap-2 p-4" role="status" aria-busy="true" aria-label="Loading editor">
      {Array.from({ length: 14 }, (_, i) => (
        <Skeleton key={i} className="h-3" />
      ))}
    </div>
  );
}

// ── 18a · No repositories ────────────────────────────────────

export function NoRepositories({ onAdd, className }: { onAdd: () => void; className?: string }) {
  return (
    <EmptyState
      icon={FolderPlus}
      size="lg"
      title="Add your first repository"
      description="Choose one of your GitHub repositories, or paste the URL of any public one. Its first scan starts when you add it."
      className={className}
      action={
        <Button variant="primary" icon={Plus} onClick={onAdd} className="mt-1" data-tour="add-repo">
          Add repository
        </Button>
      }
    />
  );
}

// ── 18b · Clean scan ─────────────────────────────────────────

export function CleanScan({ repoId, className }: { repoId: string; className?: string }) {
  // undefined while loading; null = this repository hasn't been scanned yet.
  const [summary, setSummary] = useState<Awaited<ReturnType<typeof api.getScanSummary>> | undefined>(undefined);
  const prScanRepos = useSettings((s) => s["git.pullRequestScans"]);
  const setBottomTab = useApp((s) => s.setBottomTab);
  const watching = prScanRepos.includes(repoId);
  const router = useRouter();
  // Open findings this repository has that the workspace hides (below Settings → Analysis's minimum severity).
  const hidden = useWorkspace((s) => (s.repoId === repoId ? s.hiddenBelowThreshold : 0));

  useEffect(() => {
    let live = true;
    api.getScanSummary(repoId).then((s) => live && setSummary(s));
    return () => {
      live = false;
    };
  }, [repoId]);

  const togglePrScans = () => {
    const next = watching ? prScanRepos.filter((r) => r !== repoId) : [...prScanRepos, repoId];
    void saveSettings({ "git.pullRequestScans": next }).catch(() => {});
    toast(watching ? "Pull-request scans turned off" : "Every pull request will be scanned", {
      description: watching ? undefined : `New PRs on ${summary?.fullName ?? "this repository"} run both engines in a sandbox before merge.`,
      tone: "success",
    });
  };

  // Findings exist but all are below the display threshold: never call that a clean scan (every caller shows this).
  if (hidden > 0)
    return (
      <EmptyState
        icon={EyeOff}
        size="lg"
        title={`${hidden} ${hidden === 1 ? "finding is" : "findings are"} hidden`}
        description="They are below the minimum severity shown in the workspace. Lower it in Settings → Analysis to see them."
        action={
          <Button variant="outline" size="sm" onClick={() => router.push("/settings?section=analysis")}>
            Open Settings
          </Button>
        }
        className={className}
      />
    );
  // Zero findings only means "clean" after a real review; never claim it for code that wasn't reviewed.
  if (summary === null) {
    return (
      <EmptyState
        icon={Clock}
        size="lg"
        title="Not scanned yet"
        className={className}
        description="This repository hasn't been scanned yet. Browse the code meanwhile — findings appear here after its first scan."
      />
    );
  }
  if (LIVE && summary && !summary.unavailable && summary.issues && summary.issues.length > 0) {
    // One engine finished with nothing to report but another didn't finish: that is not a clean scan.
    return (
      <EmptyState
        icon={CircleAlert}
        size="lg"
        title="No findings — but the scan wasn't complete"
        className={className}
        description={`${summary.clean?.length ? `The ${summary.clean.join(" and ")} found nothing to flag. ` : ""}${summary.issues.map((i) => `The ${i.name} ${i.status === "partial" ? "stopped early" : i.status === "skipped" ? "didn't run" : "failed"}${i.message ? `: ${i.message}` : "."}`).join(" ")}`}
        action={
          <Button variant="outline" size="sm" icon={ScrollText} onClick={() => setBottomTab(summary.issues![0].engine)}>
            View scan log
          </Button>
        }
      />
    );
  }
  if (summary?.unavailable) {
    return (
      <EmptyState
        icon={CircleAlert}
        size="lg"
        title={summary.unavailable.title}
        className={className}
        description={summary.unavailable.message}
        action={
          <Button variant="outline" size="sm" icon={ScrollText} onClick={() => setBottomTab(summary.unavailable && summary.unavailable.title.startsWith("Security") ? "security" : "review")}>
            View scan log
          </Button>
        }
      />
    );
  }

  return (
    <EmptyState
      icon={Check}
      tone="success"
      size="lg"
      title="No findings — clean scan"
      className={className}
      description={
        LIVE
          ? `The ${summary?.clean?.join(" and ") || "scan"} found nothing to flag in the files it checked.`
          : "Keep it that way: scan every pull request so new issues are caught before merge."
      }
      action={
        <div className="mt-1 flex flex-wrap justify-center gap-2">
          {/* Pull-request scans don't exist in live mode yet: don't offer them. */}
          {!LIVE && (
            <Button variant={watching ? "secondary" : "primary"} size="sm" icon={watching ? Check : GitPullRequest} aria-pressed={watching} onClick={togglePrScans}>
              {watching ? "Scanning every PR" : "Scan every PR"}
            </Button>
          )}
          <Button variant="outline" size="sm" icon={ScrollText} onClick={() => setBottomTab("review")}>
            View scan log
          </Button>
        </div>
      }
    >
      {summary ? (
        <p className="mt-2 flex flex-col gap-0.5 font-mono text-caption leading-relaxed text-muted">
          <span>
            {summary.fullName} · {summary.branch} · {summary.commit}
          </span>
          <span>
            {LIVE
              ? `${summary.filesScanned} files analysed · ${duration(summary.durationSec)}`
              : `${summary.engines} engines · ${formatCount(summary.rules)} rules · ${duration(summary.durationSec)}`}
          </span>
        </p>
      ) : (
        <span className="mt-2 flex flex-col items-center gap-1.5" aria-hidden>
          <Skeleton className="h-3 w-56" />
          <Skeleton className="h-3 w-40" />
        </span>
      )}
    </EmptyState>
  );
}

/** Files the scan covers, for "Analyzing N files…" (null until known). */
export function useScanFiles(repoId: string | null) {
  const [files, setFiles] = useState<{ repoId: string; n: number } | null>(null);
  useEffect(() => {
    if (!repoId) return;
    let live = true;
    api.getScanSummary(repoId).then((s) => live && s && setFiles({ repoId, n: s.filesScanned }), () => {});
    return () => {
      live = false;
    };
  }, [repoId]);
  return files && files.repoId === repoId ? files.n : null;
}

// ── 18d · Findings loading ───────────────────────────────────

/** Skeleton rows shaped like the real finding rows, with an "Analyzing N files…" line. */
export function FindingsLoading({ files, rows = 6, compact }: { files: number | null; rows?: number; compact?: boolean }) {
  return (
    <LoadingRegion label={files ? `Analyzing ${files} files` : "Loading findings"} className="flex flex-col">
      <p className="flex items-center gap-2 border-b border-border px-4 py-2.5 text-callout text-muted" aria-hidden>
        <span className="size-1.5 rounded-full bg-muted motion-safe:animate-pulse" />
        {files ? `Analyzing ${formatCount(files)} files…` : "Loading findings…"}
      </p>
      {!compact && (
        <div className="flex gap-1.5 border-b border-border px-4 py-3" aria-hidden>
          {[34, 60, 46, 56].map((w, i) => (
            <Skeleton key={i} className="h-6 rounded-sm" style={{ width: w }} />
          ))}
        </div>
      )}
      <ul aria-hidden>
        {Array.from({ length: rows }, (_, i) => (
          <li key={i} className="grid grid-cols-[8px_minmax(0,1fr)_48px] items-start gap-2.5 border-b border-hover px-4 py-3">
            <span className="mt-1.25 size-1.75 rounded-full bg-hover" />
            <span className="flex flex-col gap-2">
              <Skeleton className="h-3" style={{ width: `${62 + ((i * 17) % 30)}%` }} />
              <Skeleton className="h-2.5" style={{ width: `${34 + ((i * 11) % 20)}%` }} />
            </span>
            <Skeleton className="h-4 w-12 rounded-sm" />
          </li>
        ))}
      </ul>
    </LoadingRegion>
  );
}

// ── The workspace's repository did not load ──────────────────

/** The server says this repository was never scanned, so its files and findings were never fetched: said plainly, not an error and not a skeleton. */
export function NotScanned({ repoId, className }: { repoId: string | null; className?: string }) {
  return (
    <EmptyState
      icon={Clock}
      size="lg"
      title="Not scanned yet"
      className={className}
      description="This repository hasn't been scanned yet, so its files and findings aren't loaded. They appear here after its first scan."
      action={
        repoId ? (
          <Button variant="outline" size="sm" icon={RotateCw} onClick={() => void useWorkspace.getState().loadRepo(repoId, true)}>
            Check again
          </Button>
        ) : undefined
      }
    />
  );
}

/** Loading the repository failed (not "never scanned"): the findings say so and can be asked for again, instead of showing a skeleton for good. */
export function FindingsFailed({ repoId, className }: { repoId: string | null; className?: string }) {
  return <ErrorState title="Couldn't load the findings" description="Check your connection and try again." onRetry={repoId ? () => void useWorkspace.getState().loadRepo(repoId, true) : undefined} className={className} />;
}

// ── 18e · GitHub connection error ────────────────────────────

export function ConnectionError({
  error,
  onRetry,
  onReconnect,
  icon: Icon = CircleAlert,
  className,
}: {
  error: ApiErrorInfo;
  onRetry: () => void;
  onReconnect?: () => Promise<void> | void;
  icon?: LucideIcon;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState<"retry" | "reconnect" | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
  }, []);
  const details = errorDetails(error);
  const [line1, line2] = details.split("\n");
  // Bold the login inside the message.
  const parts = error.login ? error.message.split(`@${error.login}`) : [error.message];

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(`${error.title}\n${error.message}\n\n${details}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
      toast("Error details copied", { description: "Paste them into a support request or issue.", tone: "success" });
    } catch {
      toast("Couldn't copy", { description: details, tone: "error" });
    }
  };

  return (
    <div
      ref={ref}
      role="alert"
      tabIndex={-1}
      className={cn("flex animate-fade gap-4 rounded-md border border-error/35 bg-error/[.06] p-5 outline-none", className)}
    >
      <Icon size={18} className="mt-0.5 shrink-0 text-error" aria-hidden />
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <p className="text-title-3 font-semibold">{error.title}</p>
          <p className="text-body leading-relaxed text-muted">
            {parts.length === 2 ? (
              <>
                {parts[0]}
                <span className="font-mono font-medium text-text">@{error.login}</span>
                {parts[1]}
              </>
            ) : (
              error.message
            )}
          </p>
        </div>
        <pre className="overflow-x-auto rounded-md border border-border bg-bg px-3.5 py-2.5 font-mono text-callout leading-relaxed">
          <span className="text-text">{line1.split(" → ")[0]}</span>
          <span className="text-muted"> → </span>
          <span className="text-error">{line1.split(" → ")[1]}</span>
          {"\n"}
          <span className="text-dim">{line2}</span>
        </pre>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            size="sm"
            icon={RotateCw}
            loading={busy === "retry"}
            onClick={async () => {
              setBusy("retry");
              await onRetry();
              setBusy(null);
            }}
          >
            Retry
          </Button>
          {onReconnect && (
            <Button
              variant="secondary"
              size="sm"
              loading={busy === "reconnect"}
              onClick={async () => {
                setBusy("reconnect");
                await onReconnect();
                setBusy(null);
              }}
            >
              Reconnect GitHub
            </Button>
          )}
          <Button variant="ghost" size="sm" icon={copied ? CheckIn : Copy} onClick={copy} className="sm:ml-auto">
            Copy error details
          </Button>
        </div>
      </div>
    </div>
  );
}
