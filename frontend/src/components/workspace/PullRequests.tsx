"use client";

// The pull requests panel: the repository's open and recently closed pull requests as GitHub has them (title, number, author,
// branches, each status check by name, review state, whether it can merge, updated time in local time). Opening one shows its
// changed files and diffs. CodeVision's own fix pull requests are marked and offer Undo and Refresh from GitHub; findings can
// be posted on a pull request as ONE review that only comments. Read-only otherwise: nothing here merges, approves or closes
// anyone's pull request.

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { useSync } from "@/store/sync";
import { ArrowLeft, Check, ChevronDown, ChevronRight, CircleCheck, CircleDashed, CircleX, ExternalLink, GitMerge, GitPullRequest, MessageSquare, RefreshCw, Undo2 } from "lucide-react";
import { Badge, Button, Checkbox, EmptyState, IconButton, Modal, SeverityBadge, Skeleton, TabPanel, Tabs } from "@/components/ui";
import { cn } from "@/lib/cn";
import { localDateTime } from "@/lib/format";
import type { PullFile, PullList, PullRequestSummary, ReviewPlan, ReviewPosted } from "@/lib/types";
import * as api from "@/services/api";
import { useApp } from "@/store/app";
import { useWorkspace } from "@/store/workspace";
import { GitHubTrouble } from "./GitHubTrouble";

const REVIEW: Record<NonNullable<PullRequestSummary["review"]>, { label: string; tone: "success" | "error" | "neutral" }> = {
  APPROVED: { label: "Approved", tone: "success" },
  CHANGES_REQUESTED: { label: "Changes requested", tone: "error" },
  REVIEW_REQUIRED: { label: "Review required", tone: "neutral" },
};
const MERGEABLE: Record<NonNullable<PullRequestSummary["mergeable"]>, { label: string; tone: "success" | "error" | "neutral" }> = {
  MERGEABLE: { label: "No conflicts", tone: "success" },
  CONFLICTING: { label: "Has conflicts", tone: "error" },
  UNKNOWN: { label: "Mergeability unknown", tone: "neutral" },
};

function CheckIcon({ state }: { state: string }) {
  if (state === "success") return <CircleCheck size={13} className="shrink-0 text-success" aria-hidden />;
  if (state === "failure") return <CircleX size={13} className="shrink-0 text-error" aria-hidden />;
  return <CircleDashed size={13} className="shrink-0 text-warning" aria-hidden />;
}

const checkWord = (state: string) => (state === "success" ? "passed" : state === "failure" ? "failed" : state === "pending" ? "running" : state);

function checksSummary(pr: PullRequestSummary) {
  if (!pr.checks.length) return "No checks";
  const failed = pr.checks.filter((c) => c.state === "failure").length;
  const pending = pr.checks.filter((c) => c.state === "pending").length;
  const n = pr.checks.length;
  if (n === 1) return `1 check ${failed ? "failed" : pending ? "running" : "passed"}`;
  return failed ? `${failed} of ${n} checks failed` : pending ? `${pending} of ${n} checks running` : `All ${n} checks passed`;
}

function PatchView({ file }: { file: PullFile }) {
  if (file.patch === null) return <p className="px-3 py-2 text-callout text-muted">GitHub sent no diff for this file (it is binary, or too large to show).</p>;
  return (
    <pre tabIndex={0} aria-label={`Diff of ${file.path}`} className="max-h-80 overflow-auto bg-bg py-1 font-mono text-caption leading-[18px]">
      {file.patch.split("\n").map((line, i) => (
        <div
          key={i}
          className={cn(
            "px-2 break-all whitespace-pre-wrap",
            line.startsWith("@@") && "bg-accent/8 text-muted",
            line.startsWith("+") && "bg-success/10 text-success",
            line.startsWith("-") && "bg-error/10 text-error",
          )}
        >
          {line.startsWith("+") && <span className="sr-only">added: </span>}
          {line.startsWith("-") && <span className="sr-only">removed: </span>}
          {line || " "}
        </div>
      ))}
      {file.clipped && <div className="px-2 py-1 text-muted">The rest of this diff is cut here. Open the pull request on GitHub to see all of it.</div>}
    </pre>
  );
}

function FileItem({ file }: { file: PullFile }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="border-b border-hover last:border-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full min-w-0 items-center gap-1.5 px-2 py-1.5 text-left text-callout hover:bg-hover"
        aria-label={`${file.path} (${file.status}): ${file.deletions} lines removed, ${file.additions} added. ${open ? "Hide" : "Show"} the diff`}
      >
        {open ? <ChevronDown size={13} className="shrink-0 text-muted" aria-hidden /> : <ChevronRight size={13} className="shrink-0 text-muted" aria-hidden />}
        <span className="min-w-0 truncate font-mono text-callout">{file.path}</span>
        <span className="ml-auto shrink-0 font-mono text-caption">
          <span className="text-success">+{file.additions}</span> <span className="text-error">−{file.deletions}</span>
        </span>
      </button>
      {open && <PatchView file={file} />}
    </li>
  );
}

function ReviewDialog({ repoId, pr, onClose }: { repoId: string; pr: PullRequestSummary; onClose: () => void }) {
  const all = useWorkspace((s) => s.findings);
  const findings = useMemo(() => all.filter((f) => f.repoId === repoId && f.status === "open"), [all, repoId]);
  const [picked, setPicked] = useState<string[]>([]);
  const [plan, setPlan] = useState<ReviewPlan | null>(null);
  const [posted, setPosted] = useState<ReviewPosted | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = async (step: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await step();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const preview = () => run(async () => setPlan(await api.previewReview(repoId, pr.number, picked)));
  const post = () => run(async () => setPosted(await api.postReview(repoId, pr.number, picked, plan!.digest)));
  const footer = posted ? (
    <Button variant="primary" className="ml-auto" onClick={onClose} data-autofocus>
      Done
    </Button>
  ) : plan ? (
    <>
      <Button variant="ghost" className="ml-auto" onClick={() => setPlan(null)}>
        Back
      </Button>
      <Button variant="primary" icon={MessageSquare} loading={busy} disabled={!plan.comments.length} onClick={() => void post()} data-autofocus>
        Post {plan.comments.length} comment{plan.comments.length === 1 ? "" : "s"} as one review
      </Button>
    </>
  ) : (
    <>
      <Button variant="ghost" className="ml-auto" onClick={onClose}>
        Cancel
      </Button>
      <Button variant="primary" loading={busy} disabled={!picked.length} onClick={() => void preview()}>
        Preview comments
      </Button>
    </>
  );
  return (
    <Modal open onClose={onClose} title={`Comment findings on pull request #${pr.number}`} icon={MessageSquare} footer={footer} width={560}>
      <div className="flex flex-col gap-3 text-body leading-relaxed text-muted">
        {posted ? (
          <p role="status" className="text-text">
            {!LIVE && posted.sample ? "Sample: " : ""}Posted {posted.posted} comment{posted.posted === 1 ? "" : "s"} as one review that only comments
            {posted.skipped.length ? `; ${posted.skipped.length} skipped` : ""}.{" "}
            {posted.url && (
              <a href={posted.url} target="_blank" rel="noreferrer" className="text-link underline underline-offset-2">
                Open the review
              </a>
            )}
            {!LIVE && posted.sample && " Nothing was written to GitHub (mock mode)."}
          </p>
        ) : plan ? (
          <>
            <p>
              These comments are posted exactly as shown, as one review whose only action is <span className="font-medium text-text">Comment</span>: it never approves or requests
              changes.
            </p>
            {plan.comments.length ? (
              <ol className="flex flex-col gap-2">
                {plan.comments.map((c) => (
                  <li key={c.findingId} className="overflow-hidden rounded-sm border border-border">
                    <p className="border-b border-border bg-surface px-2 py-1 font-mono text-caption text-text">
                      {c.path}:{c.line}
                    </p>
                    <pre className="px-2 py-1.5 font-sans text-callout break-words whitespace-pre-wrap text-text">{c.body}</pre>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="text-text">None of these findings is on a line this pull request changes, so there is nothing to post.</p>
            )}
            {plan.skipped.length > 0 && (
              <div>
                <p className="font-medium text-text">Skipped (not on a changed line)</p>
                <ul className="flex flex-col gap-1">
                  {plan.skipped.map((s) => (
                    <li key={s.findingId}>
                      <span className="text-text">{s.title}</span> · <span className="font-mono text-callout">{s.path}:{s.line}</span>. {s.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        ) : findings.length ? (
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1">Pick the findings to comment on. Only those on lines this pull request changes are posted; the rest are listed and skipped.</legend>
            {findings.map((f) => (
              <Checkbox key={f.id} checked={picked.includes(f.id)} onChange={(on) => setPicked((p) => (on ? [...p, f.id] : p.filter((x) => x !== f.id)))} className="items-start text-text">
                <span className="flex min-w-0 flex-col">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <SeverityBadge severity={f.severity} /> {f.title}
                  </span>
                  <span className="font-mono text-caption break-all text-muted">{f.filePath}</span>
                </span>
              </Checkbox>
            ))}
          </fieldset>
        ) : (
          <p>This repository has no open findings to comment on.</p>
        )}
        {error !== null && <GitHubTrouble error={error} feature="repositories" />}
      </div>
    </Modal>
  );
}

function Detail({ repoId, pr, onBack, onChanged }: { repoId: string; pr: PullRequestSummary; onBack: () => void; onChanged: () => void }) {
  const [files, setFiles] = useState<{ files: PullFile[]; truncated: boolean } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [undo, setUndo] = useState<"ask" | "busy" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const load = useCallback(() => {
    api.pullFiles(repoId, pr.number).then((f) => {
      setError(null);
      setFiles(f);
    }, setError);
  }, [repoId, pr.number]);
  useEffect(load, [load]);
  const doUndo = async () => {
    setUndo("busy");
    try {
      const out = await api.undoPull(repoId, pr.number, true);
      setNote(out.message ?? "Done.");
      onChanged();
    } catch (e) {
      setError(e);
    } finally {
      setUndo(null);
    }
  };
  const review = pr.review ? REVIEW[pr.review] : null;
  const merge = pr.state === "open" && pr.mergeable ? MERGEABLE[pr.mergeable] : null;
  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
        <Button size="sm" variant="ghost" icon={ArrowLeft} onClick={onBack}>
          All pull requests
        </Button>
      </div>
      <div className="flex flex-col gap-2 border-b border-border p-3">
        <h3 className="text-body leading-snug font-semibold break-words">
          {pr.title} <span className="font-normal text-muted">#{pr.number}</span>
        </h3>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={pr.state === "open" ? "success" : pr.state === "merged" ? "ai" : "neutral"} icon={pr.state === "merged" ? GitMerge : GitPullRequest}>
            {pr.draft ? "Draft" : pr.state === "open" ? "Open" : pr.state === "merged" ? "Merged" : "Closed"}
          </Badge>
          {pr.codevision && <Badge tone="neutral">CodeVision fix</Badge>}
          {review && <Badge tone={review.tone}>{review.label}</Badge>}
          {merge && <Badge tone={merge.tone}>{merge.label}</Badge>}
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-callout">
          <dt className="text-muted">Author</dt>
          <dd className="min-w-0 break-all">{pr.author}</dd>
          <dt className="text-muted">Branches</dt>
          <dd className="min-w-0 font-mono text-caption break-all">
            {pr.head} → {pr.base}
          </dd>
          <dt className="text-muted">Updated</dt>
          <dd>
            <time dateTime={pr.updatedAt}>{localDateTime(pr.updatedAt)}</time>
          </dd>
        </dl>
        <div>
          <p className="text-callout font-medium">{checksSummary(pr)}</p>
          {pr.checks.length > 0 && (
            <ul className="mt-1 flex flex-col gap-0.5">
              {pr.checks.map((c, i) => (
                <li key={`${c.name}-${i}`} className="flex items-center gap-1.5 text-callout">
                  <CheckIcon state={c.state} />
                  <span className="min-w-0 truncate">{c.name}</span>
                  <span className="ml-auto text-muted">{checkWord(c.state)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {pr.url && (
            <a href={pr.url} target="_blank" rel="noreferrer" className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border-strong px-2.5 text-callout font-medium hover:bg-hover">
              Open on GitHub <ExternalLink size={12} aria-hidden />
            </a>
          )}
          {pr.state === "open" && (
            <Button size="sm" variant="outline" icon={MessageSquare} onClick={() => setReviewing(true)}>
              Comment findings
            </Button>
          )}
          {pr.codevision && pr.state === "open" && (
            <Button size="sm" variant="outline" icon={Undo2} onClick={() => setUndo("ask")}>
              Undo
            </Button>
          )}
        </div>
        {note && (
          <p role="status" className="text-callout text-success">
            {note}
          </p>
        )}
      </div>
      <div className="p-2">
        {error !== null ? (
          <GitHubTrouble error={error} feature="repositories" onRetry={load} />
        ) : !files ? (
          <Skeleton className="h-16" />
        ) : (
          <>
            <p className="px-1 pb-1 text-caption text-muted">
              {files.files.length} changed file{files.files.length === 1 ? "" : "s"}
              {files.truncated && " (the list is cut at 300 files)"}
            </p>
            <ul className="rounded-sm border border-border">
              {files.files.map((f) => (
                <FileItem key={f.path} file={f} />
              ))}
            </ul>
          </>
        )}
      </div>
      {reviewing && <ReviewDialog repoId={repoId} pr={pr} onClose={() => setReviewing(false)} />}
      <Modal
        open={undo !== null}
        onClose={() => setUndo(null)}
        title={`Undo pull request #${pr.number}?`}
        icon={Undo2}
        footer={
          <>
            <Button variant="ghost" className="ml-auto" onClick={() => setUndo(null)} data-autofocus>
              Cancel
            </Button>
            <Button variant="danger" icon={Undo2} loading={undo === "busy"} onClick={() => void doUndo()}>
              Close it and delete its branch
            </Button>
          </>
        }
      >
        <p className="text-body leading-relaxed text-muted">
          CodeVision closes this pull request (without merging it) and deletes its <span className="font-mono text-text">{pr.head}</span> branch. {pr.base} is not touched.
        </p>
      </Modal>
    </div>
  );
}

function Row({ pr, onOpen }: { pr: PullRequestSummary; onOpen: () => void }) {
  const failed = pr.checks.some((c) => c.state === "failure");
  const pending = !failed && pr.checks.some((c) => c.state === "pending");
  return (
    <li className="border-b border-hover last:border-0">
      <button type="button" onClick={onOpen} className="flex w-full min-w-0 flex-col gap-1 px-3 py-2 text-left hover:bg-hover">
        <span className="flex min-w-0 items-start gap-1.5 text-callout font-medium">
          {pr.state === "merged" ? <GitMerge size={14} className="mt-0.5 shrink-0 text-ai" aria-hidden /> : <GitPullRequest size={14} className={cn("mt-0.5 shrink-0", pr.state === "open" ? "text-success" : "text-muted")} aria-hidden />}
          <span className="min-w-0 break-words">
            {pr.title} <span className="font-normal text-muted">#{pr.number}</span>
          </span>
        </span>
        <span className="flex flex-wrap items-center gap-1.5 pl-5 text-caption text-muted">
          {pr.codevision && <Badge tone="neutral">CodeVision fix</Badge>}
          {pr.draft && <Badge>Draft</Badge>}
          <span>{pr.author}</span>
          <span aria-hidden>·</span>
          <span className="flex items-center gap-1">
            {pr.checks.length > 0 && <CheckIcon state={failed ? "failure" : pending ? "pending" : "success"} />}
            {checksSummary(pr)}
          </span>
          {pr.review && (
            <>
              <span aria-hidden>·</span>
              <span>{REVIEW[pr.review].label}</span>
            </>
          )}
          {pr.state === "open" && pr.mergeable === "CONFLICTING" && (
            <>
              <span aria-hidden>·</span>
              <span className="text-error">Has conflicts</span>
            </>
          )}
        </span>
        <span className="pl-5 font-mono text-caption break-all text-muted">
          {pr.head} → {pr.base} · <time dateTime={pr.updatedAt}>{localDateTime(pr.updatedAt)}</time>
        </span>
      </button>
    </li>
  );
}

export function PullRequests() {
  const repoId = useApp((s) => s.activeRepoId);
  if (!repoId) return <EmptyState icon={GitPullRequest} title="No repository open" description="Open a repository to see its pull requests." className="h-full" />;
  return <PullsOf key={repoId} repoId={repoId} />;
}

function PullsOf({ repoId }: { repoId: string }) {
  const [list, setList] = useState<PullList | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [tab, setTab] = useState<"open" | "closed">("open");
  const [openPr, setOpenPr] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const tabsId = useId();
  const load = useCallback(
    () =>
      api.listPulls(repoId).then((got) => {
        setError(null);
        setList(got);
      }, setError),
    [repoId],
  );
  useEffect(() => {
    void load();
  }, [load]);
  const refresh = async () => {
    setRefreshing(true);
    try {
      await api.refreshRepoFixes(repoId, true); // CodeVision's own fixes learn what became of their pull requests
    } catch {
      // the list below says what GitHub said
    }
    await useSync.getState().syncToHead(repoId, "refresh"); // the same path as the automatic one: the commit, the files and the findings too
    await load();
    setRefreshing(false);
  };
  // The list, and the open pull request's state, follow every sync of this repository.
  const synced = useSync((s) => s.byRepo[repoId]?.updatedTo);
  useEffect(() => {
    if (synced) void load();
  }, [synced, load]);
  const shown = openPr !== null ? [...(list?.open ?? []), ...(list?.closed ?? [])].find((p) => p.number === openPr) : undefined;
  return (
    <section className="flex h-full min-h-0 flex-col bg-surface" aria-label="Pull requests">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3">
        <h2 className="text-caption font-semibold tracking-[.06em] text-muted uppercase">Pull requests</h2>
        {!LIVE && list?.sample && <Badge tone="warning">Sample</Badge>}
        <IconButton icon={RefreshCw} size="sm" label="Refresh from GitHub" className={cn("ml-auto", refreshing && "motion-safe:animate-spin")} onClick={() => void refresh()} />
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        {shown ? (
          <Detail repoId={repoId} pr={shown} onBack={() => setOpenPr(null)} onChanged={() => void load()} />
        ) : error !== null ? (
          <div className="p-3">
            <GitHubTrouble error={error} feature="repositories" onRetry={() => void load()} />
          </div>
        ) : !list ? (
          <div className="flex flex-col gap-2 p-3">
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
          </div>
        ) : (
          <>
            <Tabs
              idPrefix={tabsId}
              label="Pull requests"
              size="sm"
              caps
              className="border-b border-border px-1"
              value={tab}
              onChange={setTab}
              tabs={[
                { id: "open", label: "Open", count: list.open.length },
                { id: "closed", label: "Recently closed", count: list.closed.length },
              ]}
            />
            <TabPanel idPrefix={tabsId} id={tab} className="outline-none">
              {(tab === "open" ? list.open : list.closed).length ? (
                <ul>
                  {(tab === "open" ? list.open : list.closed).map((pr) => (
                    <Row key={pr.number} pr={pr} onOpen={() => setOpenPr(pr.number)} />
                  ))}
                </ul>
              ) : (
                <EmptyState icon={Check} title={tab === "open" ? "No open pull requests" : "Nothing closed recently"} description="Pull requests on GitHub show up here." className="py-8" />
              )}
              <p className="px-3 py-2 text-caption leading-snug text-muted">Read-only: CodeVision never merges, approves or closes anyone&apos;s pull request.</p>
            </TabPanel>
          </>
        )}
      </div>
    </section>
  );
}
