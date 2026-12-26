"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Copy, ExternalLink, LoaderCircle, RefreshCw, ScanSearch, ShieldCheck, Undo2 } from "lucide-react";
import { Badge, Button, EmptyState, ErrorState, Modal, Skeleton, severityMeta, toast } from "@/components/ui";
import { FixChip } from "@/components/workspace/FixChip";
import * as api from "@/services/api";
import { useApp } from "@/store/app";
import { localWithOffset, timeAgo } from "@/lib/format";
import type { RecheckOutcome, RepoFix, UndoAllOutcome, UndoOutcome } from "@/lib/types";
import { cn } from "@/lib/cn";

// "Revert AI changes": every fix CodeVision suggested for this repository and what became of it on GitHub, with Undo.
// A status here is only what GitHub confirmed: nothing is "Reverted" until its revert pull request was merged.

type Dialog =
  | null
  | { kind: "one"; fix: RepoFix; phase: "confirm" | "working" | "done" | "error"; outcome?: UndoOutcome; message?: string }
  | { kind: "all"; phase: "confirm" | "working" | "done" | "error"; outcome?: UndoAllOutcome; message?: string };

const code = (t: string) => <code className="rounded-xs border border-border bg-bg px-1.25 py-px font-mono text-callout text-text">{t}</code>;
const CONFIRM_LABEL = { close_pr: "Close PR and delete branch", revert: "Open revert pull request", discard: "Discard suggestion", none: "Undo" } as const;

const TITLE: Record<UndoOutcome["result"], string> = {
  discarded: "Suggestion discarded",
  closed: "Pull request closed",
  already_closed: "Pull request closed",
  already_discarded: "Nothing to undo",
  already_reverted: "Already reverted",
  revert_opened: "Revert pull request opened",
  revert_open: "A revert pull request is open",
  cannot_revert: "Can't revert automatically",
  state_changed: "The pull request changed",
  nothing_to_undo: "Nothing to undo",
  reauthorize: "Reconnect GitHub",
  no_write: "No write access",
};

function PrLink({ href, children }: { href: string | null | undefined; children: string }) {
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-link hover:underline">
      {children}
      <ExternalLink size={11} aria-hidden />
    </a>
  ) : (
    <span className="text-muted">{children}</span>
  );
}

export function RevertPanel({ repoId, repoName, className }: { repoId: string; repoName: string; className?: string }) {
  const trackJob = useApp((s) => s.trackJob);
  const [fixes, setFixes] = useState<RepoFix[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: string; message: string; feature?: string } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [checks, setChecks] = useState<Record<string, { working: boolean; outcome?: RecheckOutcome }>>({});
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const refresh = useCallback(
    async (force: boolean) => {
      setRefreshing(true);
      try {
        const r = await api.refreshRepoFixes(repoId, force);
        if (!alive.current) return;
        setFixes(r.fixes);
        setNotice(r.notice);
        if (r.update?.started && r.update.job) {
          trackJob(r.update.job); // its progress streams in the workspace's header and the queue
          toast("Updating to the latest commit", { description: "A fix was merged: only the changed files are reviewed again. Nothing is marked Resolved without a re-check.", tone: "success" });
        }
        if (force && !r.notice) toast("Read from GitHub", { description: `${r.refreshed} pull request${r.refreshed === 1 ? "" : "s"} checked${!LIVE && r.sample ? " (sample)" : ""}.`, tone: "success" });
      } catch (e) {
        if (alive.current) setNotice({ kind: "error", message: e instanceof Error ? e.message : "Couldn't read from GitHub." });
      } finally {
        if (alive.current) setRefreshing(false);
      }
    },
    [repoId, trackJob],
  );

  // Opening the repository reads what is stored, then asks GitHub once (the server skips what is final or was just read).
  useEffect(() => {
    let live = true;
    setFixes(null);
    setLoadError(null);
    api
      .listRepoFixes(repoId)
      .then((rows) => {
        if (!live) return;
        setFixes(rows);
        if (rows.some((r) => !r.final)) void refresh(false);
      })
      .catch((e: unknown) => live && setLoadError(e instanceof Error ? e.message : "Couldn't load the fixes."));
    return () => {
      live = false;
    };
  }, [repoId, refresh]);

  const replace = (row: RepoFix) => setFixes((list) => (list ? list.map((x) => (x.id === row.id ? row : x)) : list));
  const undoable = (fixes ?? []).filter((x) => x.undo.action === "close_pr" || x.undo.action === "discard");
  const sample = fixes?.some((x) => x.sample) ?? false;
  const lastRead = (fixes ?? []).map((x) => x.syncedAt).filter((t): t is string => !!t).sort().at(-1);

  const runUndo = async (fix: RepoFix) => {
    setDialog({ kind: "one", fix, phase: "working" });
    try {
      const outcome = await api.undoFix(fix.id, repoId);
      replace(outcome.fix);
      setDialog({ kind: "one", fix, phase: "done", outcome });
    } catch (e) {
      setDialog({ kind: "one", fix, phase: "error", message: e instanceof Error ? e.message : "Couldn't undo this fix." });
    }
  };
  const runUndoAll = async () => {
    setDialog({ kind: "all", phase: "working" });
    try {
      const outcome = await api.undoOpenFixes(repoId);
      setFixes(outcome.fixes);
      setDialog({ kind: "all", phase: "done", outcome });
    } catch (e) {
      setDialog({ kind: "all", phase: "error", message: e instanceof Error ? e.message : "Couldn't undo the open fixes." });
    }
  };
  const recheck = async (fix: RepoFix) => {
    setChecks((c) => ({ ...c, [fix.id]: { working: true } }));
    try {
      const outcome = await api.recheckFinding(fix.findingId);
      setChecks((c) => ({ ...c, [fix.id]: { working: false, outcome } }));
    } catch (e) {
      setChecks((c) => ({ ...c, [fix.id]: { working: false, outcome: { state: "unavailable", message: e instanceof Error ? e.message : "Couldn't re-check this finding." } } }));
    }
  };

  const close = () => setDialog(null);
  return (
    <section aria-labelledby="revert-title" className={cn("flex flex-col gap-3", className)} data-tour="revert-panel">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-1.5">
          <h2 id="revert-title" className="text-body leading-none font-semibold">
            Revert AI changes
          </h2>
          <p className="text-callout text-muted">
            Every fix CodeVision suggested for this repository and what became of it on GitHub.
            {lastRead && !sample ? ` Last read from GitHub ${timeAgo(lastRead)}.` : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" icon={RefreshCw} loading={refreshing} onClick={() => void refresh(true)}>
            Refresh from GitHub
          </Button>
          <Button size="sm" variant="danger" icon={Undo2} disabled={undoable.length === 0} onClick={() => setDialog({ kind: "all", phase: "confirm" })}>
            Undo all open fixes
          </Button>
        </div>
      </div>

      {!LIVE && sample && (
        <p className="rounded-sm border border-border bg-elevated px-2.5 py-1.5 text-caption leading-snug text-muted">
          <span className="font-medium text-text">Sample data (mock mode).</span> Undo only changes these sample rows: nothing is read from or written to GitHub.
        </p>
      )}
      {notice && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-sm border border-warning/30 bg-warning/8 px-2.5 py-1.5 text-callout leading-snug text-muted">
          <span className="min-w-0 flex-1">{notice.message}</span>
          {notice.kind === "reauthorize" ? (
            <Button size="sm" variant="primary" onClick={() => void api.connectGitHub(notice.feature)}>
              Reconnect GitHub
            </Button>
          ) : (
            <Button size="sm" variant="outline" onClick={() => void refresh(true)}>
              Try again
            </Button>
          )}
        </div>
      )}

      <div className="overflow-hidden rounded-md border border-border bg-surface">
        {loadError ? (
          <ErrorState title="Couldn't load the fixes" description={loadError} onRetry={() => api.listRepoFixes(repoId).then(setFixes, (e: unknown) => setLoadError(e instanceof Error ? e.message : "Couldn't load the fixes."))} />
        ) : fixes === null ? (
          <div role="status" aria-busy="true" aria-label="Loading fixes" className="flex flex-col">
            {Array.from({ length: 3 }, (_, i) => (
              <div key={i} className="flex h-14 items-center border-b border-hover px-4.5 last:border-0">
                <Skeleton className="h-3 w-2/3" />
              </div>
            ))}
          </div>
        ) : fixes.length === 0 ? (
          <EmptyState icon={ShieldCheck} title="No fixes yet" description="Fixes appear here when you ask for one in the workspace. Nothing has been changed in this repository by CodeVision." className="py-9" />
        ) : (
          <ul aria-label="Fixes">
            {fixes.map((fix) => (
              <FixRow key={fix.id} fix={fix} check={checks[fix.id]} onUndo={() => setDialog({ kind: "one", fix, phase: "confirm" })} onRecheck={() => void recheck(fix)} />
            ))}
          </ul>
        )}
      </div>

      <UndoDialog dialog={dialog} repoName={repoName} fixes={fixes ?? []} onClose={close} onConfirmOne={(f) => void runUndo(f)} onConfirmAll={() => void runUndoAll()} />
    </section>
  );
}

function FixRow({ fix, check, onUndo, onRecheck }: { fix: RepoFix; check?: { working: boolean; outcome?: RecheckOutcome }; onUndo: () => void; onRecheck: () => void }) {
  const canUndo = fix.undo.action !== "none";
  return (
    <li data-fix={fix.id} className="flex flex-col gap-2 border-b border-hover px-4.5 py-3 last:border-0">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-2 max-sm:grid-cols-1">
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="flex items-center gap-2 text-body font-medium">
            <span className={cn("size-1.75 shrink-0 rounded-full", severityMeta[fix.severity].dot)} aria-hidden />
            <span className="truncate" title={fix.findingTitle}>
              {fix.findingTitle}
            </span>
          </span>
          <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-callout">
            <span className="truncate font-mono text-caption text-dim" title={fix.filePath}>
              {fix.filePath}
            </span>
            <FixChip status={fix.status} />
            {fix.patchOnly && <Badge>Patch only</Badge>}
            {fix.status === "merged" && fix.revertPrNumber && fix.revertState === "open" && <Badge tone="warning">Revert PR #{fix.revertPrNumber} open</Badge>}
            {fix.status === "merged" && fix.revertPrNumber && fix.revertState === "closed" && <Badge>Revert PR #{fix.revertPrNumber} closed, not merged</Badge>}
            {fix.status === "closed" && fix.branchExists === true && <Badge tone="warning">Branch still exists</Badge>}
            {fix.prNumber && <PrLink href={fix.prUrl}>{`PR #${fix.prNumber}${!LIVE && fix.sample ? " (sample)" : ""}`}</PrLink>}
            {fix.revertPrNumber && <PrLink href={fix.revertPrUrl}>{`Revert PR #${fix.revertPrNumber}${!LIVE && fix.sample ? " (sample)" : ""}`}</PrLink>}
            {fix.at && (
              <time dateTime={fix.at} title={localWithOffset(fix.at)} className="text-dim">
                {timeAgo(fix.at)}
              </time>
            )}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {fix.status === "merged" && (
            <Button size="sm" variant="outline" icon={ScanSearch} loading={check?.working} onClick={onRecheck} aria-label={`Re-check: ${fix.findingTitle}`}>
              Re-check
            </Button>
          )}
          <Button size="sm" variant="ghost" icon={Undo2} disabled={!canUndo} onClick={onUndo} title={canUndo ? undefined : fix.undo.plan} aria-label={`Undo fix: ${fix.findingTitle}`}>
            Undo
          </Button>
        </div>
      </div>
      {check?.outcome && (
        <p
          role="status"
          className={cn(
            "rounded-sm border px-2.5 py-1.5 text-callout leading-snug",
            check.outcome.state === "resolved" ? "border-success/30 bg-success/8 text-text" : check.outcome.state === "present" ? "border-warning/30 bg-warning/8 text-text" : "border-border bg-elevated text-muted",
          )}
        >
          <span className="font-medium">{check.outcome.state === "resolved" ? "Resolved. " : check.outcome.state === "present" ? "Still present. " : "Couldn't re-check. "}</span>
          {check.outcome.message}
        </p>
      )}
    </li>
  );
}

function UndoDialog({
  dialog,
  repoName,
  fixes,
  onClose,
  onConfirmOne,
  onConfirmAll,
}: {
  dialog: Dialog;
  repoName: string;
  fixes: RepoFix[];
  onClose: () => void;
  onConfirmOne: (fix: RepoFix) => void;
  onConfirmAll: () => void;
}) {
  const one = dialog?.kind === "one" ? dialog : null;
  const all = dialog?.kind === "all" ? dialog : null;
  const outcome = one?.outcome;
  const sample = one?.fix.sample || fixes.some((x) => x.sample);
  const toUndo = fixes.filter((x) => x.undo.action === "close_pr" || x.undo.action === "discard");
  const toSkip = fixes.filter((x) => x.status === "merged");
  const copyDiff = () => {
    if (outcome?.reverseDiff) void navigator.clipboard?.writeText(outcome.reverseDiff).then(() => toast("Reverse change copied"), () => {});
  };

  const title = one
    ? one.phase === "working" ? "Undoing…" : one.phase === "error" ? "Couldn't undo this fix" : outcome ? TITLE[outcome.result] : one.fix.undo.action === "revert" ? "Revert this fix?" : one.fix.undo.action === "discard" ? "Discard this suggestion?" : "Undo this fix?"
    : all
      ? all.phase === "working" ? "Undoing the open fixes…" : all.phase === "error" ? "Couldn't undo the open fixes" : all.outcome ? "Open fixes undone" : "Undo all open fixes?"
      : "Undo";

  let footer: React.ReactNode;
  if (one?.phase === "confirm") {
    footer = (
      <>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="danger" icon={Undo2} onClick={() => onConfirmOne(one.fix)}>
          {CONFIRM_LABEL[one.fix.undo.action]}
        </Button>
      </>
    );
  } else if (all?.phase === "confirm") {
    footer = (
      <>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="danger" icon={Undo2} onClick={onConfirmAll}>
          Undo {toUndo.length} open {toUndo.length === 1 ? "fix" : "fixes"}
        </Button>
      </>
    );
  } else if (outcome?.result === "reauthorize") {
    footer = (
      <>
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
        <Button variant="primary" onClick={() => void api.connectGitHub(outcome.feature)}>
          Reconnect GitHub
        </Button>
      </>
    );
  } else if (one?.phase === "error" || all?.phase === "error") {
    footer = (
      <>
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
        <Button variant="primary" onClick={() => (one ? onConfirmOne(one.fix) : onConfirmAll())}>
          Try again
        </Button>
      </>
    );
  } else if (one?.phase === "done" || all?.phase === "done") {
    footer = (
      <Button variant="primary" onClick={onClose}>
        Done
      </Button>
    );
  }

  return (
    <Modal open={dialog !== null} onClose={onClose} title={title} icon={Undo2} footer={footer} width={520}>
      <div className="flex flex-col gap-3 text-body leading-relaxed text-muted">
        {one?.phase === "confirm" && (
          <>
            <p className="font-medium text-text">{one.fix.findingTitle}</p>
            <p className="text-text">{one.fix.undo.plan}</p>
            <p className="flex items-start gap-2">
              <ShieldCheck size={15} className="mt-0.5 shrink-0 text-success" aria-hidden />
              <span>Nothing is ever pushed to your default branch, and nothing is force-pushed. This is recorded in the audit log.</span>
            </p>
            {!LIVE && sample && <p className="text-dim">Sample mode: only the sample row changes. Nothing is read from or written to GitHub.</p>}
          </>
        )}
        {all?.phase === "confirm" && (
          <>
            <p className="text-text">
              Undo the {toUndo.length} open {toUndo.length === 1 ? "fix" : "fixes"} in {code(repoName)}: each open pull request is closed and its {code("codevision/fix-…")} branch deleted, and each pending suggestion is discarded. Your default branch is not touched.
            </p>
            {toSkip.length > 0 && (
              <p>
                {toSkip.length} merged {toSkip.length === 1 ? "fix is" : "fixes are"} skipped: reverting a merged change is a pull request you review, started with Undo on that fix.
              </p>
            )}
            {!LIVE && sample && <p className="text-dim">Sample mode: only the sample rows change. Nothing is read from or written to GitHub.</p>}
          </>
        )}
        {(one?.phase === "working" || all?.phase === "working") && (
          <p role="status" className="flex items-center gap-2">
            <LoaderCircle size={15} className="animate-spin text-warning" aria-hidden />
            {sample ? "Updating the sample rows…" : "Checking GitHub and making the change…"}
          </p>
        )}
        {outcome && (
          <>
            <p role="status" className="text-text">
              {outcome.message}
            </p>
            {(outcome.result === "closed" || outcome.result === "already_closed") && outcome.prUrl && (
              <PrLink href={outcome.prUrl}>{`Closed pull request #${outcome.fix.prNumber}`}</PrLink>
            )}
            {(outcome.result === "revert_opened" || outcome.result === "revert_open") && (
              <>
                <PrLink href={outcome.revertPrUrl ?? outcome.fix.revertPrUrl}>{`Revert pull request #${outcome.fix.revertPrNumber}${!LIVE && outcome.sample ? " (sample, not created)" : ""}`}</PrLink>
                <p className="text-dim">Close the revert pull request and delete its branch on GitHub if you change your mind. The fix is shown as Reverted only after GitHub confirms the revert was merged.</p>
              </>
            )}
            {outcome.result === "cannot_revert" && outcome.reverseDiff && (
              <div className="flex flex-col gap-2">
                <pre className="max-h-56 overflow-auto rounded-md border border-border bg-sunken p-3 font-mono text-caption leading-relaxed text-text">{outcome.reverseDiff}</pre>
                <Button size="sm" variant="outline" icon={Copy} className="self-start" onClick={copyDiff}>
                  Copy reverse change
                </Button>
              </div>
            )}
          </>
        )}
        {all?.outcome && (
          <>
            {all.outcome.notice && (
              <p role="alert" className="rounded-sm border border-warning/30 bg-warning/8 px-2.5 py-1.5 text-callout text-text">
                {all.outcome.notice.message}
              </p>
            )}
            <p className="text-text">
              {all.outcome.done.length} undone, {all.outcome.skipped.length} skipped.
            </p>
            {all.outcome.done.length > 0 && (
              <ul aria-label="Undone" className="flex flex-col gap-1.5">
                {all.outcome.done.map((d) => (
                  <li key={d.fixId}>
                    <span className="text-text">{d.findingTitle}</span>: {d.message}
                  </li>
                ))}
              </ul>
            )}
            {all.outcome.skipped.length > 0 && (
              <ul aria-label="Skipped" className="flex flex-col gap-1.5">
                {all.outcome.skipped.map((d) => (
                  <li key={d.fixId}>
                    <span className="text-text">{d.findingTitle}</span> was skipped: {d.reason}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        {(one?.phase === "error" || all?.phase === "error") && <p role="alert">{one?.message ?? all?.message}</p>}
      </div>
    </Modal>
  );
}
