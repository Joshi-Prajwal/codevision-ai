"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, ChevronRight, CircleCheck, CircleDashed, Columns2, Download, ExternalLink, FlaskConical, GitPullRequest, LoaderCircle, Rows2, RotateCw, ShieldCheck, TriangleAlert, X } from "lucide-react";
import { Button, ErrorState, EvidenceBadge, Modal, SeverityBadge, Skeleton, toast } from "@/components/ui";
import * as api from "@/services/api";
import type { ApproveResult, FixReviewData } from "@/lib/types";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";
import dynamic from "next/dynamic";
import { EDITOR_FONTS, lineHeightFor, useSettings } from "@/store/settings";
import { fileKey, sortFindings, useWorkspace } from "@/store/workspace";
import { FileIcon } from "./FileIcon";
import { BroaderPlan } from "./BroaderPlan";
import { FixChip } from "./FixChip";
import { EDITOR_THEME, defineCodeVisionTheme } from "./monacoTheme";
import "@/lib/monacoLoader";

// Monaco is heavy and browser-only: load it on demand, never on the server.
const DiffEditor = dynamic(() => import("@monaco-editor/react").then((m) => m.DiffEditor), { ssr: false, loading: () => <Skeleton className="m-4 h-40" /> });

export function FixReview({ findingId }: { findingId: string }) {
  const router = useRouter();
  const theme = useApp((s) => s.theme);
  const repos = useApp((s) => s.repos);
  const setActiveRepo = useApp((s) => s.setActiveRepo);
  const loadRepo = useWorkspace((s) => s.loadRepo);
  const openPullRequest = useWorkspace((s) => s.openPullRequest);
  const rejectFix = useWorkspace((s) => s.rejectFix);
  const reviewAgain = useWorkspace((s) => s.reviewAgain);
  const startValidation = useWorkspace((s) => s.startValidation);
  const validation = useWorkspace((s) => s.validation);
  const wsFindings = useWorkspace((s) => s.findings);
  const buffers = useWorkspace((s) => s.buffers);
  const editorFont = useSettings((s) => s["editor.fontFamily"]);
  const editorFontSize = useSettings((s) => s["editor.fontSize"]);
  const [data, setData] = useState<{ id: string; review: FixReviewData } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [split, setSplit] = useState(true);
  const [busy, setBusy] = useState<null | "approve" | "reject" | "again">(null);
  const [nonce, setNonce] = useState(0);
  // The approve confirmation: asks, works, then says what happened (a pull request, a patch to download, or why not).
  const [dialog, setDialog] = useState<
    null | { phase: "confirm" } | { phase: "working" } | { phase: "done"; result: ApproveResult; path?: string } | { phase: "error"; message: string }
  >(null);
  // @monaco-editor/react disposes diff models before resetting the widget on unmount
  // ("TextModel got disposed before DiffEditorWidget model got reset"). Keep the models,
  // and dispose them ourselves once the editor is gone.
  const diffModels = useRef<{ dispose: () => void }[]>([]);
  useEffect(
    () => () => {
      const models = diffModels.current;
      setTimeout(() => models.forEach((m) => m.dispose()), 0);
    },
    [],
  );

  // Load the finding's repo into the workspace, then build the review from the open buffer (if any).
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const early = LIVE ? await api.getFixReview(findingId) : null; // live: the review carries its finding
        const finding = early?.finding ?? (await api.getFinding(findingId));
        setActiveRepo(finding.repoId);
        await loadRepo(finding.repoId);
        const buf = useWorkspace.getState().buffers[fileKey(finding.repoId, finding.fix?.filePath ?? finding.filePath)];
        const review = early ?? (await api.getFixReview(findingId, buf?.content));
        if (live) setData({ id: findingId, review });
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : "Couldn't load this fix.");
      }
    })();
    return () => {
      live = false;
    };
  }, [findingId, nonce, loadRepo, setActiveRepo]);

  const current = data?.id === findingId ? data.review : null;
  // Approve (button, palette or Ctrl/⌘+Enter) opens the confirmation; only its confirm button acts (rule 3).
  // Pressed twice (or palette + button) it is still one dialog, and the confirm button can't fire twice.
  const approving = useRef(false);
  const approveCurrent = () => {
    if (!current || approving.current) return;
    setDialog((d) => d ?? { phase: "confirm" });
  };
  const confirmApprove = async () => {
    if (!current || approving.current) return;
    approving.current = true;
    setDialog({ phase: "working" });
    try {
      const { result, path } = await openPullRequest(current.finding.id, current.fix);
      setDialog({ phase: "done", result, path });
    } catch (e) {
      setDialog({ phase: "error", message: e instanceof Error ? e.message : "Couldn't create the pull request." });
    } finally {
      approving.current = false;
    }
  };
  const closeDialog = () => {
    if (!approving.current) setDialog(null);
  };

  // Expose Approve to the command palette / Ctrl+Enter while this fix can be approved.
  const approveRef = useRef<() => void>(() => {});
  useEffect(() => {
    approveRef.current = approveCurrent;
  });
  const livePending = current ? ["proposed", "failed"].includes((wsFindings.find((f) => f.id === current.finding.id)?.fix ?? current.fix).status) : false;
  const validating = !!current && validation?.findingId === current.finding.id && validation.status === "running";
  const openOrder = sortFindings(wsFindings.filter((f) => f.status === "open"), buffers);
  const findingRef = current ? `F${String(openOrder.findIndex((f) => f.id === current.finding.id) + 1 || 1).padStart(2, "0")}` : "";
  const setApproveTarget = useApp((s) => s.setApproveTarget);
  useEffect(() => {
    if (!livePending || validating || !findingRef) return;
    setApproveTarget({ run: () => approveRef.current(), ref: findingRef });
    return () => setApproveTarget(null);
  }, [livePending, validating, findingRef, setApproveTarget]);

  const review = current;
  if (error) {
    return (
      <div className="p-10">
        <ErrorState title="Fix unavailable" description={error} onRetry={() => (setError(null), setNonce((n) => n + 1))} />
      </div>
    );
  }
  if (!review) {
    return (
      <div className="flex h-full flex-col gap-5 px-10 pt-6" role="status" aria-busy="true" aria-label="Loading fix review">
        <Skeleton className="h-3 w-64" />
        <Skeleton className="h-6 w-96" />
        <Skeleton className="h-32 w-full rounded-md" />
        <Skeleton className="min-h-60 w-full flex-1 rounded-md" />
      </div>
    );
  }

  const { finding, fix } = review;
  const repo = repos.find((r) => r.id === finding.repoId);
  const liveFix = wsFindings.find((f) => f.id === finding.id)?.fix ?? fix;
  const pending = liveFix.status === "proposed";
  // A pull request that failed to open leaves the fix as it was: it can be approved (or rejected) again.
  const decidable = pending || liveFix.status === "failed";
  const running = validation?.findingId === finding.id && validation.status === "running";
  const passedRun = validation?.findingId === finding.id && validation.status === "passed";
  const conf = fix.confidence ?? 80;
  const validatedFinding = finding.evidence === "validated" && finding.validation?.status === "passed";
  const lines = review.added + review.removed;

  const reviewAgainNow = async () => {
    setBusy("again");
    try {
      await reviewAgain(finding.id);
      toast("New proposal ready", { description: "The review engine re-derived the fix from the current file." });
      setNonce((n) => n + 1);
    } catch (e) {
      toast("Couldn't write a new fix", { tone: "error", description: e instanceof Error ? e.message : undefined });
    } finally {
      setBusy(null);
    }
  };

  if (liveFix.status === "no_fix") {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-auto px-4 pt-6 sm:px-10">
          <h1 className="text-title-1 leading-tight font-semibold tracking-[-0.01em]">Fix: {finding.title}</h1>
          {liveFix.broader ? (
            <div className="max-w-[760px]">
              <BroaderPlan broader={liveFix.broader} sample={fix.sample} />
            </div>
          ) : (
            <div role="status" className="flex max-w-[760px] flex-col gap-2 rounded-md border border-warning/30 bg-warning/8 px-5 py-4">
              <span className="flex items-center gap-2 text-body font-medium">
                <TriangleAlert size={15} className="text-warning" aria-hidden />
                No automatic fix
                {!LIVE && fix.sample && <span className="rounded-sm border border-border px-1.5 py-0.5 text-caption font-normal text-muted">Sample data</span>}
              </span>
              <p className="text-body leading-relaxed text-muted">{fix.error ?? "No change passed CodeVision's safety checks."}</p>
              <p className="text-body leading-relaxed text-muted">Nothing was changed. Use the explanation in the findings panel to fix it by hand, or try again.</p>
            </div>
          )}
        </div>
        <footer className="flex min-h-17 shrink-0 flex-wrap items-center justify-end gap-2.5 border-t border-border bg-surface px-4 py-3 sm:px-10">
          <Button variant="ghost" icon={RotateCw} loading={busy === "again"} disabled={busy !== null} onClick={reviewAgainNow}>
            Review again
          </Button>
          <Button variant="outline" onClick={() => router.push("/workspace")}>
            Back to findings
          </Button>
        </footer>
      </div>
    );
  }

  const approve = approveCurrent;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-auto px-4 pt-6 sm:px-10">
        <header className="flex flex-col gap-2.5">
          <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 font-mono text-callout text-dim">
            <Link href={`/repo/${finding.repoId}`} className="rounded-xs hover:text-text">
              {repo?.fullName ?? finding.repoId}
            </Link>
            <ChevronRight size={11} aria-hidden />
            <Link href="/workspace" className="rounded-xs hover:text-text">
              Findings
            </Link>
            <ChevronRight size={11} aria-hidden />
            <span aria-current="page" className="text-muted">
              Fix review
            </span>
          </nav>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-title-1 leading-tight font-semibold tracking-[-0.01em]">Fix: {finding.title}</h1>
            <SeverityBadge severity={finding.severity} />
            {!pending &&
              (["approved", "rejected", "superseded"].includes(liveFix.status) ? (
                <span className={cn("rounded-sm px-2 py-0.75 text-caption font-medium", liveFix.status === "approved" ? "bg-success/12 text-success" : "bg-hover text-muted")}>
                  {liveFix.status === "approved" ? "Approved" : liveFix.status === "rejected" ? "Rejected" : "Superseded"}
                </span>
              ) : (
                <FixChip status={liveFix.status} />
              ))}
            {!LIVE && fix.sample && <span className="rounded-sm border border-border px-2 py-0.75 text-caption text-muted">Sample data</span>}
          </div>
        </header>

        {liveFix.status === "pr_opened" && (
          <p role="status" className="flex flex-wrap items-center gap-2 rounded-md border border-success/30 bg-success/8 px-4 py-3 text-body">
            <GitPullRequest size={15} className="text-success" aria-hidden />
            {!LIVE && liveFix.sample ? (
              <span>
                Sample pull request #{liveFix.prNumber} on <code className="font-mono text-callout">{liveFix.branch}</code>. Mock mode: nothing was created on GitHub.
              </span>
            ) : (
              <>
                <span>Pull request opened. The default branch was not touched.</span>
                <a href={liveFix.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-link hover:underline">
                  #{liveFix.prNumber} on <code className="font-mono text-callout">{liveFix.branch}</code>
                  <ExternalLink size={12} aria-hidden />
                </a>
              </>
            )}
          </p>
        )}
        {review.stale && (
          <p role="status" className="flex items-center gap-2 rounded-md border border-warning/30 bg-warning/8 px-4 py-3 text-body">
            <TriangleAlert size={15} className="text-warning" aria-hidden />
            The file changed since this fix was written, so it can&apos;t be approved. Use Review again.
          </p>
        )}
        {liveFix.status === "failed" && (
          <p role="alert" className="flex items-center gap-2 rounded-md border border-error/30 bg-error/8 px-4 py-3 text-body">
            <TriangleAlert size={15} className="text-error" aria-hidden />
            {liveFix.error ?? "The pull request couldn't be opened."} Nothing was merged; you can approve again.
          </p>
        )}
        {pending && liveFix.error && (
          <p role="status" className="flex items-center gap-2 rounded-md border border-warning/30 bg-warning/8 px-4 py-3 text-body">
            <TriangleAlert size={15} className="text-warning" aria-hidden />
            {liveFix.error} Use Review again.
          </p>
        )}

        <section aria-label="Fix summary" className="grid rounded-md border border-border bg-surface lg:grid-cols-[minmax(0,1fr)_260px]">
          <div className="flex flex-col gap-3 border-b border-border px-5 py-4.5 lg:border-r lg:border-b-0">
            <div className="flex flex-wrap items-center gap-2">
              <EvidenceBadge evidence={finding.evidence} />
              <span className="font-mono text-caption text-dim">
                {[finding.cwe, `${lines} ${lines === 1 ? "line" : "lines"} changed`, fix.filePath].filter(Boolean).join(" · ")}
              </span>
            </div>
            <p className="max-w-[760px] text-body leading-relaxed text-pretty">{fix.rationale}</p>
            <ul className="flex flex-wrap gap-x-4.5 gap-y-2" aria-label="Validation results">
              {(fix.checks ?? []).map((c) => (
                <li key={c} className="flex items-center gap-1.5 text-callout text-muted">
                  {running ? (
                    <LoaderCircle size={13} className="animate-spin text-warning" aria-hidden />
                  ) : LIVE || validatedFinding || passedRun ? (
                    <CircleCheck size={13} className="text-success" aria-hidden />
                  ) : (
                    <CircleDashed size={13} className="text-dim" aria-hidden />
                  )}
                  {c}
                </li>
              ))}
            </ul>
            {(fix.flags?.length ?? 0) > 0 && (
              <div role="note" className="flex max-w-[760px] flex-col gap-1.5 rounded-sm border border-warning/30 bg-warning/8 px-3 py-2.5">
                <span className="flex items-center gap-1.5 text-callout font-medium">
                  <TriangleAlert size={13} className="text-warning" aria-hidden />
                  Check before merging
                </span>
                <ul className="list-disc pl-5 text-callout leading-relaxed text-muted">
                  {fix.flags!.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
          <div className="flex flex-col justify-center gap-2.5 px-5 py-4.5">
            <div className="flex items-baseline justify-between">
              <span className="text-callout font-medium text-muted">Confidence</span>
              {fix.confidenceLevel ? (
                <span className="text-title-1 leading-none font-medium capitalize">{fix.confidenceLevel}</span>
              ) : (
                <span className="font-mono text-title-1 leading-none font-medium">
                  {conf}
                  <span className="text-body text-muted">%</span>
                </span>
              )}
            </div>
            <div className="grid grid-cols-20 gap-0.5" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={conf} aria-label="Confidence">
              {Array.from({ length: 20 }, (_, i) => (
                <span key={i} className={cn("h-1.5 rounded-[1px]", i < Math.round(conf / 5) ? "bg-success" : "bg-border")} />
              ))}
            </div>
            <p className="text-caption leading-snug text-dim">
              {LIVE
                ? "Assessed by the review engine and checked against the file. A suggested change is not run in a sandbox, so review it before merging."
                : validatedFinding
                  ? "Based on sandbox replay and test results"
                  : "Based on rule matches and test results — not yet reproduced in the sandbox"}
            </p>
          </div>
        </section>

        <section aria-label={`Diff of ${fix.filePath}`} className="flex min-h-80 flex-1 animate-rise flex-col overflow-hidden rounded-md border border-border bg-bg">
          <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border bg-elevated px-3.5 font-mono text-callout">
            <FileIcon name={fix.filePath} />
            <span className="truncate">{fix.filePath}</span>
            <span className="ml-1.5 text-caption text-success">+{review.added}</span>
            <span className="text-caption text-error">−{review.removed}</span>
            <span className="ml-auto flex items-center gap-2">
              {/* aria-disabled while running keeps focus here, so closing the drawer returns to it. */}
              {!LIVE && <Button
                variant="outline"
                size="sm"
                icon={FlaskConical}
                onClick={() => !running && startValidation(finding.id)}
                disabled={!pending}
                aria-disabled={running || undefined}
                className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
              >
                {running ? "Validating…" : "Validate"}
              </Button>}
              <span role="radiogroup" aria-label="Diff layout" className="flex items-center gap-0.5 rounded-sm border border-border p-0.5 font-sans text-caption font-medium">
                {[
                  { v: true, label: "Split", icon: Columns2 },
                  { v: false, label: "Unified", icon: Rows2 },
                ].map((o) => (
                  <button
                    key={o.label}
                    type="button"
                    role="radio"
                    aria-checked={split === o.v}
                    onClick={() => setSplit(o.v)}
                    className={cn("flex items-center gap-1.25 rounded-xs px-2 py-1 transition-colors", split === o.v ? "bg-hover text-text" : "text-muted hover:text-text")}
                  >
                    <o.icon size={12} aria-hidden />
                    {o.label}
                  </button>
                ))}
              </span>
            </span>
          </div>
          <div className={cn("grid h-8.5 shrink-0 border-b border-border bg-surface text-callout font-medium text-muted", split && "grid-cols-2")}>
            <span className={cn("flex items-center gap-2 px-3.5", split && "border-r border-border")}>
              <span className="size-1.75 rounded-[2px] bg-error" aria-hidden />
              <span className="text-text">Original</span>
              <span className="font-mono text-caption text-dim">HEAD · {review.commit}</span>
              {!split && (
                <>
                  <span className="mx-1 text-border" aria-hidden>→</span>
                  <span className="size-1.75 rounded-[2px] bg-success" aria-hidden />
                  <span className="text-text">Suggested</span>
                  <span className="font-mono text-caption text-dim">working tree</span>
                </>
              )}
            </span>
            {split && (
              <span className="flex items-center gap-2 px-3.5">
                <span className="size-1.75 rounded-[2px] bg-success" aria-hidden />
                <span className="text-text">Suggested</span>
                <span className="font-mono text-caption text-dim">working tree</span>
              </span>
            )}
          </div>
          <div className="min-h-0 flex-1">
            <DiffEditor
              original={review.original}
              modified={review.suggested}
              language={finding.filePath.endsWith(".py") ? "python" : finding.filePath.endsWith(".go") ? "go" : finding.filePath.endsWith(".rs") ? "rust" : "typescript"}
              originalModelPath={`fix-original/${fix.id}`}
              modifiedModelPath={`fix-suggested/${fix.id}`}
              keepCurrentOriginalModel
              keepCurrentModifiedModel
              theme={EDITOR_THEME}
              beforeMount={(monaco) => defineCodeVisionTheme(monaco, theme === "dark")}
              onMount={(editor) => {
                const { original, modified } = editor.getModel() ?? {};
                if (original && modified) diffModels.current.push(original, modified);
                const reveal = () => {
                  const first = editor.getLineChanges()?.[0];
                  if (first) editor.getModifiedEditor().revealLineInCenter(first.modifiedStartLineNumber);
                };
                editor.onDidUpdateDiff(reveal);
                reveal();
              }}
              loading={<Skeleton className="m-4 h-40" />}
              options={{
                readOnly: true,
                originalEditable: false,
                renderSideBySide: split,
                minimap: { enabled: false },
                scrollBeyondLastLine: false,
                renderOverviewRuler: false,
                enableSplitViewResizing: false,
                fontSize: editorFontSize,
                lineHeight: lineHeightFor(editorFontSize) + 3,
                fontFamily: EDITOR_FONTS[editorFont].stack(),
                automaticLayout: true,
                hideUnchangedRegions: { enabled: true, contextLineCount: 5, minimumLineCount: 3 },
                ariaLabel: `Diff for ${fix.filePath}: original on the left, suggested on the right`,
              }}
            />
          </div>
        </section>
      </div>

      <footer className="flex min-h-17 shrink-0 flex-wrap items-center gap-2.5 border-t border-border bg-surface px-4 py-3 sm:px-10">
        <ShieldCheck size={16} className="text-muted" aria-hidden />
        <span className="text-body text-muted">
          {running
            ? "Approve unlocks when all validation steps pass."
            : LIVE
              ? `Approve opens a pull request from ${review.branch ?? "a new branch"}. ${review.defaultBranch ?? "The default branch"} is not touched.`
              : "You're approving this change — it will edit your file."}
        </span>
        <span className="ml-auto flex flex-wrap items-center justify-end gap-2">
          <Button
            variant="ghost"
            icon={RotateCw}
            loading={busy === "again"}
            disabled={busy !== null || running}
            onClick={reviewAgainNow}
          >
            Review again
          </Button>
          <Button
            variant="outline"
            icon={X}
            className="hover:border-error hover:text-error"
            loading={busy === "reject"}
            disabled={!decidable || busy !== null}
            onClick={async () => {
              setBusy("reject");
              await rejectFix(finding.id);
              toast("Fix rejected", { description: "Nothing was changed. The finding stays open." });
              router.push("/workspace");
            }}
          >
            Reject
          </Button>
          <Button variant="success" icon={Check} loading={busy === "approve" || dialog?.phase === "working"} disabled={!decidable || running || busy !== null || !!review.stale} onClick={approve} data-tour="approve">
            Approve
          </Button>
        </span>
      </footer>

      <ApproveDialog
        dialog={dialog}
        branch={review.branch ?? ""}
        defaultBranch={review.defaultBranch ?? "the default branch"}
        sample={!LIVE}
        filePath={fix.filePath}
        onConfirm={confirmApprove}
        onClose={closeDialog}
        onDone={(path) => {
          setDialog(null);
          if (!LIVE && path) toast(`Fix applied to ${path.slice(path.lastIndexOf("/") + 1)}`, { tone: "success", description: "The file is modified in your editor — review and save with Ctrl+S." });
          router.push("/workspace");
        }}
        onRegenerate={() => {
          setDialog(null);
          void reviewAgainNow();
        }}
      />
    </div>
  );
}

function ApproveDialog({
  dialog,
  branch,
  defaultBranch,
  sample,
  filePath,
  onConfirm,
  onClose,
  onDone,
  onRegenerate,
}: {
  dialog: null | { phase: "confirm" } | { phase: "working" } | { phase: "done"; result: ApproveResult; path?: string } | { phase: "error"; message: string };
  branch: string;
  defaultBranch: string;
  sample: boolean;
  filePath: string;
  onConfirm: () => void;
  onClose: () => void;
  onDone: (path?: string) => void;
  onRegenerate: () => void;
}) {
  const code = (t: string) => <code className="rounded-xs border border-border bg-bg px-1.25 py-px font-mono text-callout text-text">{t}</code>;
  const done = dialog?.phase === "done" ? dialog : null;
  const result = done?.result;
  const title =
    dialog?.phase === "working" ? "Creating the pull request…"
    : result?.result === "pr_opened" ? (!LIVE && result.sample ? "Sample pull request" : "Pull request opened")
    : result?.result === "patch" ? "Download the patch instead"
    : result?.result === "reauthorize" ? "Reconnect GitHub"
    : result?.result === "file_changed" ? "The file changed"
    : dialog?.phase === "error" ? "Couldn't create the pull request"
    : "Open a pull request?";
  return (
    <Modal
      open={dialog !== null}
      onClose={onClose}
      title={title}
      icon={GitPullRequest}
      footer={
        dialog?.phase === "confirm" ? (
          <>
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button variant="success" icon={Check} onClick={onConfirm}>Create branch and pull request</Button>
          </>
        ) : result?.result === "pr_opened" ? (
          <Button variant="success" onClick={() => onDone(done?.path)}>Done</Button>
        ) : result?.result === "patch" ? (
          <>
            <Button variant="ghost" onClick={onClose}>Close</Button>
            <a
              href={api.apiHref(result.patchUrl)}
              className="inline-flex h-9 items-center gap-2 rounded-md bg-accent px-3.5 text-body font-medium text-on-accent transition-colors hover:bg-accent-strong"
            >
              <Download size={14} aria-hidden />
              Download patch
            </a>
          </>
        ) : result?.result === "reauthorize" ? (
          <>
            <Button variant="ghost" onClick={onClose}>Close</Button>
            <Button variant="primary" onClick={() => void api.connectGitHub(result.feature)}>Reconnect GitHub</Button>
          </>
        ) : result?.result === "file_changed" ? (
          <>
            <Button variant="ghost" onClick={onClose}>Close</Button>
            <Button variant="primary" icon={RotateCw} onClick={onRegenerate}>Review again</Button>
          </>
        ) : dialog?.phase === "error" ? (
          <>
            <Button variant="ghost" onClick={onClose}>Close</Button>
            <Button variant="primary" onClick={onConfirm}>Try again</Button>
          </>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-3 text-body leading-relaxed text-muted">
        {dialog?.phase === "confirm" && (
          <>
            <p>
              This creates the branch {code(branch)} from the latest commit of {code(defaultBranch)} and opens a pull request into {code(defaultBranch)} with the change to {code(filePath)}.
            </p>
            <p className="flex items-start gap-2 text-text">
              <ShieldCheck size={15} className="mt-0.5 shrink-0 text-success" aria-hidden />
              <span>{defaultBranch} is not touched. Nothing is merged until you merge the pull request on GitHub.</span>
            </p>
            {!LIVE && sample && <p className="text-dim">Sample mode: no branch or pull request is created on GitHub. The sample change is applied in your editor.</p>}
          </>
        )}
        {dialog?.phase === "working" && (
          <p role="status" className="flex items-center gap-2">
            <LoaderCircle size={15} className="animate-spin text-warning" aria-hidden />
            Checking the file, creating the branch and opening the pull request…
          </p>
        )}
        {result?.result === "pr_opened" &&
          (!LIVE && result.sample ? (
            <p>
              Sample pull request #{result.prNumber} on {code(result.branch)}. Mock mode: nothing was created on GitHub. The sample change is applied in your editor.
            </p>
          ) : (
            <>
              <p>
                {result.alreadyOpened ? "This fix already has a pull request." : "GitHub confirmed the pull request."} {defaultBranch} was not touched.
              </p>
              <a href={result.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-link hover:underline">
                Pull request #{result.prNumber} on {code(result.branch)}
                <ExternalLink size={12} aria-hidden />
              </a>
            </>
          ))}
        {result?.result === "patch" && <p>{result.reason}</p>}
        {result?.result === "reauthorize" && <p>{result.message}</p>}
        {result?.result === "file_changed" && <p>{result.message}</p>}
        {dialog?.phase === "error" && <p role="alert">{dialog.message}</p>}
      </div>
    </Modal>
  );
}
