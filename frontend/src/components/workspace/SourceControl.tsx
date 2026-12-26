"use client";

// The source control view (Ctrl+Shift+G): the files changed in this repository's working copy (edits saved in the editor,
// or the assistant's change set taken in), each with its diff; stage or unstage a file or a hunk; discard (asks first); a
// commit message prefilled from the findings fixed; and "Commit to a fix branch and open a pull request", whose
// confirmation is the developer's approval of exactly the staged changes. Edits stay on the server until then: nothing
// reaches GitHub before that click, and the default branch is never written.

import { useEffect, useId, useState } from "react";
import { Check, ChevronDown, ChevronRight, ExternalLink, FileCode2, GitBranch, GitPullRequest, ListChecks, Minus, Plus, RefreshCw, Undo2 } from "lucide-react";
import { Badge, Button, EmptyState, IconButton, Modal } from "@/components/ui";
import { cn } from "@/lib/cn";
import type { WorkingCopyCommit, WorkingFile, WorkingHunk } from "@/lib/types";
import { ReconnectGitHub } from "@/components/workspace/GitHubTrouble";
import { useApp } from "@/store/app";
import { useAssistant } from "@/store/assistant";
import { useSourceControl } from "@/store/sourceControl";
import { useWorkspace } from "@/store/workspace";

type Discard = { path: string; hunk?: WorkingHunk } | null;

function DiffLines({ hunk }: { hunk: WorkingHunk }) {
  return (
    <pre tabIndex={0} aria-label={`Change at line ${hunk.start}: ${hunk.removed} removed, ${hunk.added} added`} className="max-h-60 overflow-auto bg-bg py-1 font-mono text-caption leading-[18px]">
      {hunk.lines.map(([op, text], i) => (
        <div key={i} className={cn("px-2 break-all whitespace-pre-wrap", op === "+" && "bg-success/10 text-success", op === "-" && "bg-error/10 text-error")}>
          <span className="text-muted select-none">{op === " " ? " " : op} </span>
          {op !== " " && <span className="sr-only">{op === "+" ? "added: " : "removed: "}</span>}
          {text || " "}
        </div>
      ))}
    </pre>
  );
}

function FileRow({ file, section, onDiscard }: { file: WorkingFile; section: "staged" | "changes"; onDiscard: (d: Discard) => void }) {
  const repoId = useApp((s) => s.activeRepoId)!;
  const stage = useSourceControl((s) => s.stage);
  const openFile = useWorkspace((s) => s.openFile);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = file.hunks.filter((h) => (section === "staged" ? h.staged : !h.staged));
  const name = file.path.split("/").pop()!;
  const dir = file.path.slice(0, file.path.length - name.length).replace(/\/$/, "");
  const staging = section === "changes";
  const act = async (hunks?: string[]) => setError(await stage(repoId, staging, file.path, hunks));
  const added = shown.reduce((n, h) => n + h.added, 0);
  const removed = shown.reduce((n, h) => n + h.removed, 0);
  return (
    <li className="border-b border-hover last:border-0">
      <div className="flex items-center gap-1 pr-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 pl-2 text-left text-callout hover:bg-hover"
          aria-label={`${file.path}: ${removed} lines removed, ${added} added. ${open ? "Hide" : "Show"} the diff`}
        >
          {open ? <ChevronDown size={13} className="shrink-0 text-muted" aria-hidden /> : <ChevronRight size={13} className="shrink-0 text-muted" aria-hidden />}
          <FileCode2 size={13} className="shrink-0 text-muted" aria-hidden />
          <span className="min-w-0 truncate">
            {name} {dir && <span className="text-caption text-muted">{dir}</span>}
          </span>
          <span className="ml-auto shrink-0 font-mono text-caption">
            <span className="text-success">+{added}</span> <span className="text-error">−{removed}</span>
          </span>
        </button>
        <IconButton icon={staging ? Plus : Minus} size="sm" label={`${staging ? "Stage" : "Unstage"} ${file.path}`} onClick={() => void act()} />
        {staging && <IconButton icon={Undo2} size="sm" label={`Discard changes to ${file.path}`} onClick={() => onDiscard({ path: file.path })} />}
      </div>
      {error && (
        <p role="alert" className="px-3 pb-1.5 text-callout text-error">
          {error}
        </p>
      )}
      {open && (
        <div className="flex flex-col gap-2 px-2 pb-2.5">
          <Button size="sm" variant="ghost" icon={FileCode2} className="self-start" onClick={() => void openFile(repoId, file.path)}>
            Open in the editor
          </Button>
          {shown.map((h) => (
            <div key={h.id} className="overflow-hidden rounded-sm border border-border">
              <DiffLines hunk={h} />
              <div className="flex flex-wrap items-center gap-1.5 border-t border-border bg-surface px-2 py-1">
                <span className="mr-auto text-caption text-muted">Line {h.start}</span>
                <Button size="sm" variant="outline" icon={staging ? Plus : Minus} onClick={() => void act([h.id])}>
                  {staging ? "Stage hunk" : "Unstage hunk"}
                </Button>
                {staging && (
                  <Button size="sm" variant="ghost" icon={Undo2} onClick={() => onDiscard({ path: file.path, hunk: h })}>
                    Discard hunk
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </li>
  );
}

function Section({ title, files, section, action, onDiscard }: { title: string; files: WorkingFile[]; section: "staged" | "changes"; action: React.ReactNode; onDiscard: (d: Discard) => void }) {
  const id = useId();
  if (!files.length) return null;
  return (
    <section aria-labelledby={id} className="flex flex-col">
      <div className="flex items-center gap-2 bg-surface px-3 py-1.5">
        <h3 id={id} className="text-caption font-semibold tracking-[.06em] text-muted uppercase">
          {title}
        </h3>
        <Badge>{files.length}</Badge>
        <span className="ml-auto">{action}</span>
      </div>
      <ul>
        {files.map((f) => (
          <FileRow key={`${section}-${f.path}`} file={f} section={section} onDiscard={onDiscard} />
        ))}
      </ul>
    </section>
  );
}

export function SourceControl() {
  const repoId = useApp((s) => s.activeRepoId);
  const repo = useApp((s) => s.repos.find((r) => r.id === s.activeRepoId));
  const copy = useSourceControl((s) => (repoId ? s.byRepo[repoId] : undefined));
  const loadError = useSourceControl((s) => (repoId ? s.errors[repoId] : null));
  const load = useSourceControl((s) => s.load);
  const stage = useSourceControl((s) => s.stage);
  const discard = useSourceControl((s) => s.discard);
  const setMessage = useSourceControl((s) => s.setMessage);
  const importChangeSet = useSourceControl((s) => s.importChangeSet);
  const commit = useSourceControl((s) => s.commit);
  const reloadBuffer = useWorkspace((s) => s.reloadBuffer);
  const readySet = useAssistant((s) => (repoId ? Object.values(s.of(repoId).changeSets).find((c) => c.status === "ready") : undefined));
  const [draft, setDraft] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [working, setWorking] = useState(false);
  const [outcome, setOutcome] = useState<WorkingCopyCommit | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toDiscard, setToDiscard] = useState<Discard>(null);
  const messageId = useId();

  useEffect(() => {
    if (repoId) void load(repoId);
  }, [repoId, load]);

  if (!repoId || !repo) return <EmptyState icon={GitBranch} title="No repository open" description="Open a repository to see its changes." className="h-full" />;
  const files = copy?.files ?? [];
  const message = draft ?? copy?.message ?? copy?.defaultMessage ?? "";
  const stagedFiles = files.filter((f) => f.staged > 0);
  const changedFiles = files.filter((f) => f.staged < f.total);

  const doCommit = async () => {
    setWorking(true);
    setError(null);
    try {
      const out = await commit(repoId, message);
      setOutcome(out);
      setDraft(null);
      setConfirming(false);
      for (const f of stagedFiles) await reloadBuffer(repoId, f.path);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The pull request couldn't be opened.");
    } finally {
      setWorking(false);
    }
  };
  const doDiscard = async () => {
    if (!toDiscard) return;
    const why = await discard(repoId, toDiscard.path, toDiscard.hunk ? [toDiscard.hunk.id] : undefined);
    if (why) setError(why);
    else await reloadBuffer(repoId, toDiscard.path);
    setToDiscard(null);
  };

  return (
    <section className="flex h-full min-h-0 flex-col bg-surface" aria-label="Source control">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3">
        <h2 className="text-caption font-semibold tracking-[.06em] text-muted uppercase">Source control</h2>
        {!LIVE && copy?.sample && <Badge tone="warning">Sample</Badge>}
        <IconButton icon={RefreshCw} size="sm" label="Reload the changes" className="ml-auto" onClick={() => void load(repoId)} />
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        {copy?.baseChanged && (
          <p role="status" className="border-b border-warning/30 bg-warning/8 px-3 py-2 text-callout leading-snug text-text">
            Base changed on GitHub. These changes were started on <span className="font-mono">{copy.baseCommit}</span>, and the files now show <span className="font-mono">{copy.shownCommit}</span>. Nothing was changed or dropped:
            look at each diff before you commit.
          </p>
        )}
        <div className="flex flex-col gap-2 border-b border-border p-3">
          <label htmlFor={messageId} className="text-callout font-medium">
            Commit message
          </label>
          <textarea
            id={messageId}
            rows={3}
            value={message}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => draft !== null && void setMessage(repoId, draft)}
            placeholder="Describe the change"
            className="resize-y rounded-sm border border-border bg-bg px-2 py-1.5 text-callout leading-snug outline-none focus-visible:border-focus"
          />
          {/* The primary button's look, but its long label wraps in a narrow sidebar. */}
          <button
            type="button"
            disabled={!copy?.staged || !message.trim()}
            onClick={() => setConfirming(true)}
            className="inline-flex min-h-7 items-start gap-1.5 rounded-md bg-accent px-2.5 py-1.5 text-left text-callout font-medium text-on-accent transition-colors hover:bg-accent-strong disabled:pointer-events-none disabled:opacity-50"
          >
            <GitPullRequest size={14} className="mt-px shrink-0" aria-hidden />
            Commit to a fix branch and open a pull request
          </button>
          <p className="text-caption leading-snug text-muted">
            Your edits stay here, on CodeVision&apos;s server, until you approve them. Nothing is pushed to {repo.defaultBranch}.
          </p>
          {readySet && (
            <Button
              size="sm"
              variant="outline"
              icon={ListChecks}
              onClick={async () => {
                const why = await importChangeSet(repoId, readySet.id);
                if (why) setError(why);
                else for (const i of readySet.items) await reloadBuffer(repoId, i.file);
              }}
            >
              Take in the assistant&apos;s change set
            </Button>
          )}
          {outcome && (
            <p role="status" className={cn("text-callout leading-snug", outcome.result === "pr_opened" ? "text-success" : "text-warning")}>
              {outcome.result === "pr_opened" ? (
                outcome.prUrl ? (
                  <a href={outcome.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-2">
                    Pull request #{outcome.prNumber} opened on {outcome.branch} <ExternalLink size={11} aria-hidden />
                  </a>
                ) : (
                  outcome.message
                )
              ) : (
                outcome.message
              )}
            </p>
          )}
          {outcome?.result === "reauthorize" && outcome.feature && <ReconnectGitHub feature={outcome.feature} label="Grant it now" />}
          {(error || loadError) && (
            <p role="alert" className="text-callout text-error">
              {error ?? loadError}
            </p>
          )}
        </div>
        {files.length === 0 ? (
          <EmptyState
            icon={GitBranch}
            title="No changes"
            description="Edit a file and save it (Ctrl+S), or take in the assistant's change set. Changes are listed here until you open a pull request with them."
            className="py-8"
          />
        ) : (
          <>
            <Section
              title="Staged changes"
              files={stagedFiles}
              section="staged"
              onDiscard={setToDiscard}
              action={
                <Button size="sm" variant="ghost" icon={Minus} onClick={() => void stage(repoId, false)}>
                  Unstage all
                </Button>
              }
            />
            <Section
              title="Changes"
              files={changedFiles}
              section="changes"
              onDiscard={setToDiscard}
              action={
                <Button size="sm" variant="ghost" icon={Plus} onClick={() => void stage(repoId, true)}>
                  Stage all
                </Button>
              }
            />
          </>
        )}
        {copy?.lastPr && !outcome && (
          <p className="border-t border-border px-3 py-2 text-caption text-muted">
            Last pull request: #{copy.lastPr.number} on <span className="font-mono">{copy.lastPr.branch}</span>
            {copy.lastPr.url && (
              <>
                {" · "}
                <a href={copy.lastPr.url} target="_blank" rel="noreferrer" className="text-link underline underline-offset-2">
                  open it
                </a>
              </>
            )}
          </p>
        )}
      </div>

      <Modal
        open={confirming}
        onClose={() => setConfirming(false)}
        title="Open a pull request with your staged changes?"
        icon={GitPullRequest}
        footer={
          <>
            <Button variant="ghost" className="ml-auto" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button variant="success" icon={Check} loading={working} onClick={() => void doCommit()} data-autofocus>
              Approve and open pull request
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2.5 text-body leading-relaxed text-muted">
          <p>
            This click is your approval of exactly these changes: one commit on a new <span className="font-mono text-text">codevision/fix-*</span> branch from {repo.defaultBranch}, and one pull
            request into {repo.defaultBranch}. {repo.defaultBranch} itself is not touched.
          </p>
          <ul className="flex flex-col gap-0.5">
            {stagedFiles.map((f) => (
              <li key={f.path} className="font-mono text-callout break-all text-text">
                {f.path} <span className="text-success">+{f.hunks.filter((h) => h.staged).reduce((n, h) => n + h.added, 0)}</span>{" "}
                <span className="text-error">−{f.hunks.filter((h) => h.staged).reduce((n, h) => n + h.removed, 0)}</span>
              </li>
            ))}
          </ul>
          <p className="font-medium text-text">{message.split("\n")[0]}</p>
          {!LIVE && copy?.sample && <p>Sample (mock mode): nothing is written to GitHub.</p>}
          {error && (
            <p role="alert" className="text-error">
              {error}
            </p>
          )}
        </div>
      </Modal>
      <Modal
        open={toDiscard !== null}
        onClose={() => setToDiscard(null)}
        title={toDiscard?.hunk ? "Discard this change?" : `Discard changes to ${toDiscard?.path.split("/").pop() ?? "this file"}?`}
        icon={Undo2}
        footer={
          <>
            <Button variant="ghost" className="ml-auto" onClick={() => setToDiscard(null)} data-autofocus>
              Cancel
            </Button>
            <Button variant="danger" icon={Undo2} onClick={() => void doDiscard()}>
              Discard
            </Button>
          </>
        }
      >
        <p className="text-body leading-relaxed text-muted">
          {toDiscard?.hunk ? `The change at line ${toDiscard.hunk.start} of ${toDiscard?.path} goes, and the scanned text comes back there.` : `Every change to ${toDiscard?.path} goes, and the file is as it was scanned again.`} This
          can&apos;t be undone.
        </p>
      </Modal>
    </section>
  );
}
