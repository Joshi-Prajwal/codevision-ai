"use client";

// Blame and line history for the open file, at the scanned commit. The bar above the editor turns the blame gutter on and
// says, for the line the cursor is on, who changed it last, when (local time), the commit message (masked) and a link, so
// the keyboard gets what the gutter hover shows. "Line history" lists the commits that changed the selected lines (or the
// cursor line), each opening its diff.

import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, ExternalLink, GitCommitHorizontal, History, UserRound } from "lucide-react";
import { Button, Modal, Skeleton } from "@/components/ui";
import { cn } from "@/lib/cn";
import { localDateTime } from "@/lib/format";
import type { BlameCommit, BlameResult, CommitDiff, LineHistory } from "@/lib/types";
import * as api from "@/services/api";
import { blameKey, useBlame } from "@/store/blame";
import { useSourceControl } from "@/store/sourceControl";
import { useWorkspace } from "@/store/workspace";
import { GitHubTrouble } from "./GitHubTrouble";

export const blameAt = (blame: BlameResult | undefined, line: number) => blame?.ranges.find((r) => line >= r.start && line <= r.end);

/** The gutter label of a line: the commit and author on the first line of each blame range. */
export function gutterLabel(blame: BlameResult, line: number): string {
  const r = blameAt(blame, line);
  if (!r) return "";
  return r.start === line ? `${r.commit.short} ${r.commit.author}`.slice(0, 22) : "";
}

export function CommitSummary({ commit, compact }: { commit: BlameCommit; compact?: boolean }) {
  const [subject, ...rest] = commit.message.split("\n");
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-callout">
        <GitCommitHorizontal size={13} className="shrink-0 text-muted" aria-hidden />
        <a href={commit.url} target="_blank" rel="noreferrer" className="font-mono text-link underline-offset-2 hover:underline">
          {commit.short}
          <span className="sr-only"> (open the commit on GitHub)</span>
        </a>
        <span className="flex items-center gap-1">
          <UserRound size={12} className="text-muted" aria-hidden />
          {commit.author}
        </span>
        {commit.date && (
          <time dateTime={commit.date} className="text-muted">
            {localDateTime(commit.date)}
          </time>
        )}
      </p>
      <p className={cn("text-callout break-words text-text", compact && "truncate")}>{subject || "(no message)"}</p>
      {!compact && rest.join("\n").trim() && <p className="text-callout break-words whitespace-pre-wrap text-muted">{rest.join("\n").trim()}</p>}
    </div>
  );
}

function DiffOf({ repoId, sha, path }: { repoId: string; sha: string; path: string }) {
  const [diff, setDiff] = useState<CommitDiff | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    api.getCommitDiff(repoId, sha, path).then(setDiff, setError);
  }, [repoId, sha, path]);
  if (error !== null) return <GitHubTrouble error={error} feature="repositories" />;
  if (!diff) return <Skeleton className="h-10" />;
  const file = diff.files.find((f) => f.path === path);
  const others = diff.files.filter((f) => f.path !== path);
  return (
    <div className="flex flex-col gap-1.5">
      {diff.message.includes("\n") && <p className="text-callout break-words whitespace-pre-wrap text-muted">{diff.message}</p>}
      {file?.patch ? (
        <pre tabIndex={0} aria-label={`Diff of ${path} in ${diff.short}`} className="max-h-64 overflow-auto rounded-sm border border-border bg-bg py-1 font-mono text-caption leading-[18px]">
          {file.patch.split("\n").map((line, i) => (
            <div key={i} className={cn("px-2 break-all whitespace-pre-wrap", line.startsWith("@@") && "text-muted", line.startsWith("+") && "bg-success/10 text-success", line.startsWith("-") && "bg-error/10 text-error")}>
              {line.startsWith("+") && <span className="sr-only">added: </span>}
              {line.startsWith("-") && <span className="sr-only">removed: </span>}
              {line || " "}
            </div>
          ))}
        </pre>
      ) : (
        <p className="text-callout text-muted">GitHub sent no diff of this file for this commit (binary, or too large).</p>
      )}
      {others.length > 0 && (
        <p className="text-caption text-muted">
          Also changed: <span className="font-mono">{others.map((f) => f.path).join(", ")}</span>
        </p>
      )}
    </div>
  );
}

export function LineHistoryDialog({ repoId, path, start, end, onClose }: { repoId: string; path: string; start: number; end: number; onClose: () => void }) {
  const [history, setHistory] = useState<LineHistory | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    api.getLineHistory(repoId, path, start, end).then(setHistory, setError);
  }, [repoId, path, start, end]);
  const lines = start === end ? `line ${start}` : `lines ${start}–${end}`;
  return (
    <Modal open onClose={onClose} title={`History of ${lines}`} icon={History} width={600}>
      <div className="flex flex-col gap-2.5 text-body leading-relaxed text-muted">
        <p>
          The commits that changed {lines} of <span className="font-mono text-callout break-all text-text">{path}</span>, newest first, from the scanned commit back. Each one opens its diff.
          {!LIVE && history?.sample && " Sample (mock mode)."}
        </p>
        {error !== null ? (
          <GitHubTrouble error={error} feature="repositories" />
        ) : !history ? (
          <Skeleton className="h-16" />
        ) : history.commits.length === 0 ? (
          <p className="text-text">GitHub lists no commit that changed these lines.</p>
        ) : (
          <ol className="flex flex-col gap-1.5">
            {history.commits.map((c) => (
              <li key={c.sha} className="rounded-sm border border-border">
                <button
                  type="button"
                  aria-expanded={open === c.sha}
                  onClick={() => setOpen((o) => (o === c.sha ? null : c.sha))}
                  className="flex w-full min-w-0 items-start gap-1.5 px-2.5 py-2 text-left hover:bg-hover"
                  aria-label={`${c.short} by ${c.author}${c.date ? `, ${localDateTime(c.date)}` : ""}: ${c.message.split("\n")[0]}. ${open === c.sha ? "Hide" : "Show"} its diff`}
                >
                  {open === c.sha ? <ChevronDown size={14} className="mt-0.5 shrink-0" aria-hidden /> : <ChevronRight size={14} className="mt-0.5 shrink-0" aria-hidden />}
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate text-callout text-text">{c.message.split("\n")[0] || "(no message)"}</span>
                    <span className="font-mono text-caption">
                      {c.short} · {c.author}
                      {c.date && ` · ${localDateTime(c.date)}`}
                    </span>
                  </span>
                </button>
                {open === c.sha && (
                  <div className="flex flex-col gap-1.5 border-t border-border p-2.5">
                    <a href={c.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 self-start text-callout text-link underline underline-offset-2">
                      Open {c.short} on GitHub <ExternalLink size={11} aria-hidden />
                    </a>
                    <DiffOf repoId={repoId} sha={c.sha} path={path} />
                  </div>
                )}
              </li>
            ))}
          </ol>
        )}
        {history?.ended === "created" && <p>The file was created in the last commit listed.</p>}
        {history?.ended === "renamed" && <p>The file was renamed there; history before the rename isn&apos;t followed.</p>}
        {history?.ended === "no-diff" && <p>GitHub sent no diff for an older commit (too large), so the history stops there.</p>}
        {history?.limited && <p>Only the most recent commits are shown. Open the file&apos;s history on GitHub for older ones.</p>}
      </div>
    </Modal>
  );
}

/** Above the editor: the blame toggle, Line history, and the cursor line's blame (the keyboard's view of the gutter). */
export function BlameBar({ repoId, path, dirty }: { repoId: string; path: string; dirty: boolean }) {
  const on = useBlame((s) => s.on);
  const toggle = useBlame((s) => s.toggle);
  const load = useBlame((s) => s.load);
  const entry = useBlame((s) => s.byFile[blameKey(repoId, path)]);
  const cursor = useWorkspace((s) => s.cursor);
  const selection = useWorkspace((s) => s.selection);
  const [history, setHistory] = useState<{ start: number; end: number } | null>(null);
  const edited = useSourceControl((s) => dirty || Boolean(s.byRepo[repoId]?.files.some((f) => f.path === path)));
  useEffect(() => {
    if (on) void load(repoId, path);
  }, [on, repoId, path, load]);
  const line = cursor?.line ?? 1;
  const range = selection ? { start: selection.startLine, end: selection.endLine } : { start: line, end: line };
  const blame = entry && "blame" in entry ? entry.blame : undefined;
  const here = blameAt(blame, line);
  return (
    <div className="flex min-w-0 shrink-0 flex-col border-b border-border bg-surface">
      <div className="flex min-w-0 items-center gap-1.5 px-2 py-1">
        <Button size="sm" variant={on ? "secondary" : "ghost"} icon={UserRound} aria-pressed={on} onClick={toggle}>
          Blame
        </Button>
        <Button size="sm" variant="ghost" icon={History} onClick={() => setHistory(range)}>
          Line history
          <span className="sr-only">{range.start === range.end ? ` of line ${range.start}` : ` of lines ${range.start} to ${range.end}`}</span>
        </Button>
        {on && blame && here && (
          <div className="ml-1 min-w-0 flex-1" aria-live="polite">
            <span className="sr-only">Line {line} was last changed in </span>
            <CommitSummary commit={here.commit} compact />
          </div>
        )}
      </div>
      {on && entry && "loading" in entry && <p className="px-3 pb-1.5 text-callout text-muted">Loading blame…</p>}
      {on && entry && "error" in entry && (
        <div className="px-2 pb-2">
          <GitHubTrouble error={entry.error} feature="repositories" />
        </div>
      )}
      {on && blame && !blame.available && <p className="px-3 pb-1.5 text-callout text-muted">{blame.message}</p>}
      {on && blame && edited && <p className="px-3 pb-1.5 text-callout text-muted">Blame shows the scanned commit; your unsaved or uncommitted edits aren&apos;t in it, so some lines may be off.</p>}
      {history && <LineHistoryDialog repoId={repoId} path={path} start={history.start} end={history.end} onClose={() => setHistory(null)} />}
    </div>
  );
}
