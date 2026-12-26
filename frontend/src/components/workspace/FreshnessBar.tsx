"use client";

// Which commit the workspace shows, and whether GitHub has moved on. Read on open, when the window gets focus and every few
// minutes (the server asks GitHub with an ETag, so an unchanged branch is cheap, and waits out a rate limit). When the branch
// is ahead, a bar says so, names the CodeVision fix pull requests in the new commits, and offers "Update to latest" (an
// incremental scan of the head) and "View latest file" (a read-only comparison: the snapshot and the head never share one
// editor). Nothing here marks a finding Resolved: only a re-check does.

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpCircle, CircleAlert, FileDiff, GitCommitHorizontal, RefreshCw } from "lucide-react";
import { Button, Modal, ProgressBar, Skeleton } from "@/components/ui";
import { cn } from "@/lib/cn";
import { clockTime } from "@/lib/format";
import { sideBySide, type DiffRow } from "@/lib/lineDiff";
import { isActive } from "@/lib/queue";
import type { LatestFile } from "@/lib/types";
import * as api from "@/services/api";
import { useApp } from "@/store/app";
import { useSharedFreshness } from "@/store/freshness";
import { splitKey, useWorkspace } from "@/store/workspace";
import { freshnessWord, sameSha } from "@/lib/sync";
import { useSync } from "@/store/sync";
import { BranchSwitcher } from "./BranchSwitcher";

const EVERY = 3 * 60_000; // a background check every few minutes
const FOCUS_GAP = 30_000; // a focus within this long of the last check doesn't ask again

/** The freshness of one repository, checked on open, on focus and every few minutes, never during a rate limit. */
function useFreshness(repoId: string | null) {
  // The answer lives in the shared store (the status bar reads it too, and a sync replaces it in the same step as everything else on
  // screen). Kept with the repository it is about, so another repository never shows a stale answer while its own loads.
  const data = useSharedFreshness((s) => (s.repoId === repoId ? s.data : null));
  const last = useRef(0);
  const waitUntil = useRef(0); // GitHub's rate-limit reset: no check before it
  const latest = useRef(0); // the newest request: an older answer that arrives after it is dropped
  const check = useCallback(() => {
    if (!repoId) return;
    last.current = Date.now();
    const mine = ++latest.current;
    api.getFreshness(repoId).then(
      (d) => {
        if (mine !== latest.current) return;
        waitUntil.current = d.state === "rate_limited" && d.retryAt ? Date.parse(d.retryAt) : 0;
        useSharedFreshness.setState({ repoId, data: d });
      },
      (e: unknown) => {
        if (mine === latest.current) useSharedFreshness.setState({ repoId, data: { state: "unavailable", message: e instanceof Error ? e.message : "GitHub couldn't be checked." } });
      },
    );
  }, [repoId]);
  useEffect(() => {
    check();
    // With the socket open the server checks the head by itself when the tab returns (store/sync.ts): this check is for when it is not.
    const onFocus = () => !api.queueOpen() && Date.now() - last.current > FOCUS_GAP && Date.now() > waitUntil.current && check();
    const timer = setInterval(() => Date.now() > waitUntil.current && check(), EVERY);
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [check]);
  // Which repository's answer the shared store holds, and how to ask again (the status bar's click).
  const publish = useSharedFreshness((s) => s.publish);
  useEffect(() => {
    const held = useSharedFreshness.getState();
    publish({ repoId, data: held.repoId === repoId ? held.data : null, check });
  }, [publish, repoId, check]);
  useEffect(() => () => publish({ repoId: null, data: null, check: null }), [publish]);
  return { data, check };
}

const CONTEXT = 3; // unchanged lines kept around a change; longer unchanged runs fold

const TONE: Record<DiffRow["kind"], [string, string]> = {
  same: ["", ""],
  changed: ["bg-error/10", "bg-success/10"],
  removed: ["bg-error/10", ""],
  added: ["", "bg-success/10"],
};

/** A read-only side-by-side comparison: line numbers, removed lines tinted on the left, added ones on the right. */
export function SideBySide({ left, right, label }: { left: string; right: string; label: string }) {
  const rows = useMemo(() => sideBySide(left, right), [left, right]);
  if (rows === null) return <p className="px-6 py-4 text-body text-muted">The file changed too much to compare here. Open it on GitHub instead.</p>;
  if (rows.every((r) => r.kind === "same")) return <p className="px-6 py-4 text-body text-muted">No difference: the file is the same as when it was scanned.</p>;
  const shown: (DiffRow | { fold: number })[] = [];
  for (let i = 0; i < rows.length; ) {
    let j = i;
    while (j < rows.length && rows[j].kind === "same") j++;
    const run = j - i;
    if (run > 2 * CONTEXT + 1) {
      if (i > 0) shown.push(...rows.slice(i, i + CONTEXT));
      shown.push({ fold: run - (i > 0 ? CONTEXT : 0) - (j < rows.length ? CONTEXT : 0) });
      if (j < rows.length) shown.push(...rows.slice(j - CONTEXT, j));
    } else shown.push(...rows.slice(i, j));
    if (j < rows.length) shown.push(rows[j++]);
    i = j;
  }
  const cell = (side: DiffRow["left"], tone: string, mark: string) => (
    <>
      <span className={cn("px-2 text-right text-dim select-none", tone)}>{side?.n ?? ""}</span>
      <span className={cn("pr-3 whitespace-pre-wrap break-all", tone)}>
        {side && mark && <span className="sr-only">{mark} </span>}
        {side?.text ?? ""}
      </span>
    </>
  );
  return (
    <div role="region" aria-label={label} tabIndex={0} className="glass-solid max-h-[min(60vh,560px)] overflow-auto py-1 font-mono text-callout leading-[19px]">
      {shown.map((r, k) =>
        "fold" in r ? (
          <p key={k} className="border-y border-glass-border bg-bg/50 px-6 py-0.5 text-caption text-dim">
            {r.fold} unchanged line{r.fold === 1 ? "" : "s"}
          </p>
        ) : (
          <div key={k} className="grid grid-cols-[3rem_minmax(0,1fr)_3rem_minmax(0,1fr)]">
            <Fragment>{cell(r.left, TONE[r.kind][0], r.kind === "same" ? "" : "removed")}</Fragment>
            <Fragment>{cell(r.right, TONE[r.kind][1], r.kind === "same" ? "" : "added")}</Fragment>
          </div>
        ),
      )}
    </div>
  );
}

function LatestFileDialog({ repoId, path, onClose }: { repoId: string; path: string | null; onClose: () => void }) {
  const [file, setFile] = useState<LatestFile | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!path) return;
    let live = true;
    api.getLatestFile(repoId, path).then(
      (f) => live && setFile(f),
      (e: unknown) => live && setError(e instanceof Error ? e.message : "The latest file couldn't be read."),
    );
    return () => {
      live = false;
    };
  }, [repoId, path]);
  return (
    <Modal open={path !== null} onClose={onClose} title={path ? `Latest ${path.split("/").pop()}` : ""} description="Read-only. The scanned snapshot on the left, the branch's head on the right." icon={FileDiff} width={1040} bleed>
      {error ? (
        <p role="alert" className="px-6 py-4 text-body text-error">
          {error}
        </p>
      ) : !file ? (
        <Skeleton className="m-6 h-60" />
      ) : (
        <div className="flex flex-col">
          <div className="grid grid-cols-2 border-y border-glass-border text-callout">
            <span className="flex items-center gap-2 px-6 py-2">
              <span className="size-1.75 rounded-[2px] bg-dim" aria-hidden />
              Scanned snapshot <span className="font-mono text-dim">{file.scannedCommit ?? "—"}</span>
            </span>
            <span className="flex items-center gap-2 px-3.5 py-2">
              <span className="size-1.75 rounded-[2px] bg-accent" aria-hidden />
              {file.branch} now <span className="font-mono text-dim">{file.head}</span>
              {!LIVE && file.sample && <span className="text-dim">· sample</span>}
            </span>
          </div>
          {file.latest === null || file.scanned === null ? (
            <p className="px-6 py-4 text-body text-muted">{file.latest === null ? `${file.path} no longer exists on ${file.branch}.` : `${file.path} wasn't in the scanned snapshot.`}</p>
          ) : (
            <SideBySide left={file.scanned} right={file.latest} label={`Comparison of ${file.path}: snapshot and ${file.branch}`} />
          )}
        </div>
      )}
    </Modal>
  );
}

export function FreshnessBar() {
  const repoId = useApp((s) => s.activeRepoId);
  const trackJob = useApp((s) => s.trackJob);
  const job = useApp((s) => s.queue.findLast((j) => j.repoId === s.activeRepoId));
  const activeTab = useWorkspace((s) => s.activeTab);
  const { data, check } = useFreshness(repoId);
  const shown = useApp((s) => s.repos.find((r) => r.id === s.activeRepoId)?.commit ?? null); // the commit on screen: the chip and the status bar read it too
  const sync = useSync((s) => (repoId ? s.byRepo[repoId] : undefined));
  const syncToHead = useSync((s) => s.syncToHead);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const updating = job && (job.status === "queued" || isActive(job)) ? job : null;

  // A scan of this repository finished (an update, or any re-scan): look again.
  const finished = job && !updating ? `${job.id}:${job.status}` : "";
  useEffect(() => {
    if (finished) check();
  }, [finished, check]);

  // The server says it shows a commit the screen does not: take it in now, whatever missed it (the sync is one function for every path).
  const serverShows = data?.scanned ?? null;
  useEffect(() => {
    if (repoId && serverShows && shown && !sameSha(serverShows, shown)) void syncToHead(repoId, "mismatch");
  }, [repoId, serverShows, shown, syncToHead]);

  // "Updated to 3ba6b77" stays for a few seconds, then goes (a polite line, never a toast).
  const updatedTo = sync?.updatedTo ?? null;
  useEffect(() => {
    if (!repoId || !updatedTo) return;
    const timer = setTimeout(() => useSync.getState().clearUpdated(repoId), 6000);
    return () => clearTimeout(timer);
  }, [repoId, updatedTo]);

  if (!repoId || !data || data.state === "unscanned") return null;
  const openPath = activeTab && splitKey(activeTab).repoId === repoId ? splitKey(activeTab).path : null;
  const behind = data.state === "behind" || data.state === "diverged";
  const update = async () => {
    setStarting(true);
    setError(null);
    try {
      trackJob(await api.updateToLatest(repoId));
    } catch (e) {
      setError(e instanceof Error ? e.message : "The update couldn't start.");
    } finally {
      setStarting(false);
    }
  };
  const prs = data.fixPrs ?? [];
  const pinned = sync?.mode === "pinned";
  const remote = sync?.remote ?? data.head ?? null;
  const phaseState = sync && sync.phase !== "ok" ? ({ rate_limited: "rate_limited", offline: "unavailable", reconnect: "reconnect" } as const)[sync.phase] : data.state;
  const retryAt = sync && sync.phase !== "ok" ? sync.retryAt : data.retryAt;
  const word = freshnessWord({ mode: sync?.mode ?? "following", displayed: shown, remote, updating: Boolean(sync?.updating), state: phaseState, retryAt: retryAt ? clockTime(retryAt) : undefined });
  const newer = pinned && Boolean(remote) && Boolean(shown) && !sameSha(remote, shown);
  const goLatest = () => {
    if (!repoId) return;
    useSync.getState().setMode(repoId, "following");
    void syncToHead(repoId, "action");
  };

  return (
    <div className="shrink-0">
      <div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border bg-surface px-4 py-1 text-caption text-muted">
        {data.branch && data.scanned && <BranchSwitcher repoId={repoId} branch={data.branch} commit={data.scanned} />}
        <span className="flex items-center gap-1">
          <GitCommitHorizontal size={13} aria-hidden />
          scanned <span className="font-mono text-text">{shown ?? data.scanned}</span>
        </span>
        {data.head && (
          <>
            <span className="text-border" aria-hidden>
              ·
            </span>
            <span>
              on GitHub now <span className={cn("font-mono", behind ? "text-warning" : "text-text")}>{data.head}</span>
            </span>
          </>
        )}
        {word.kind !== "unknown" && <span className={cn("text-dim", (word.kind === "offline" || word.kind === "rate-limited" || word.kind === "reconnect") && "text-muted")}>· {word.text}</span>}
        {newer && (
          <button type="button" onClick={goLatest} className="rounded-xs text-link underline-offset-2 hover:underline">
            Newer commit available · Go to latest
          </button>
        )}
        {updatedTo && <span aria-live="polite" className="text-dim">· Updated to <span className="font-mono">{updatedTo}</span></span>}
        {!LIVE && data.sample && <span className="text-dim">· sample</span>}
        <button
          type="button"
          aria-pressed={pinned}
          onClick={() => (pinned ? goLatest() : repoId && useSync.getState().setMode(repoId, "pinned"))}
          className="rounded-xs text-dim hover:text-text"
          title={pinned ? "Follow the branch again" : "Keep showing this commit, even when the branch moves on"}
        >
          {pinned ? "Unpin" : "Pin this commit"}
        </button>
        {data.checkedAt && (
          <button type="button" onClick={() => repoId && void syncToHead(repoId, "refresh").then(check)} className="ml-auto flex items-center gap-1 rounded-xs text-dim hover:text-text" aria-label="Check GitHub for new commits">
            <RefreshCw size={11} aria-hidden />
            checked {clockTime(data.checkedAt)}
          </button>
        )}
      </div>

      {updating && updating.trigger === "update" ? (
        <div role="status" className="flex flex-wrap items-center gap-3 border-b border-accent/25 bg-accent/6 px-4 py-2 text-callout">
          <ArrowUpCircle size={14} className="shrink-0 text-muted" aria-hidden />
          <span>
            Updating to the latest commit{data.head ? ` (${data.head})` : ""}: only the changed files are reviewed again. {updating.status === "queued" ? "Queued…" : `${updating.progress}%`}
          </span>
          <span className="w-32">
            <ProgressBar label="Update progress" value={updating.progress} size={2} />
          </span>
        </div>
      ) : behind ? (
        <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-warning/30 bg-warning/8 px-4 py-2 text-callout text-text">
          <CircleAlert size={14} className="shrink-0 text-warning" aria-hidden />
          <span className="min-w-0 flex-1 text-pretty">
            You are viewing the scan of <span className="font-mono">{data.scanned}</span>. {data.branch} is now {data.ahead} commit{data.ahead === 1 ? "" : "s"} ahead
            {data.state === "diverged" ? " (and the branch was rewritten)" : ""}
            {prs.length > 0 && (
              <>
                {" "}
                (includes fix PR{" "}
                {prs.map((p, i) => (
                  <span key={p.number}>
                    {i > 0 && ", "}
                    {p.url ? (
                      <a href={p.url} target="_blank" rel="noreferrer" className="underline underline-offset-2">
                        #{p.number}
                      </a>
                    ) : (
                      `#${p.number}`
                    )}
                  </span>
                ))}
                )
              </>
            )}
            .
          </span>
          <span className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" icon={ArrowUpCircle} loading={starting} onClick={() => void update()}>
              Update to latest
            </Button>
            <Button size="sm" variant="outline" icon={FileDiff} disabled={!openPath} title={openPath ? undefined : "Open a file first"} onClick={() => setViewing(openPath)}>
              View latest file
            </Button>
          </span>
          {error && (
            <p role="alert" className="basis-full text-callout text-error">
              {error}
            </p>
          )}
        </div>
      ) : data.state === "rate_limited" ? (
        <p role="status" className="border-b border-border bg-surface px-4 py-1.5 text-callout text-muted">
          GitHub is limiting requests right now, so new commits can&apos;t be checked. Checking again {data.retryAt ? `after ${clockTime(data.retryAt)}` : "later"}.
        </p>
      ) : data.state === "reconnect" ? (
        <div role="status" className="flex flex-wrap items-center gap-2 border-b border-warning/30 bg-warning/8 px-4 py-1.5 text-callout text-muted">
          <span className="min-w-0 flex-1">{data.message}</span>
          <Button size="sm" variant="primary" onClick={() => void api.connectGitHub()}>
            Reconnect GitHub
          </Button>
        </div>
      ) : data.state === "unavailable" ? (
        <div role="status" className="flex flex-wrap items-center gap-2 border-b border-border bg-surface px-4 py-1.5 text-callout text-muted">
          <span className="min-w-0 flex-1">Couldn&apos;t check GitHub for new commits: {data.message}</span>
          <Button size="sm" variant="outline" onClick={() => check()}>
            Try again
          </Button>
        </div>
      ) : null}
      {data.reconnect && data.state !== "reconnect" && (
        <p className="border-b border-border bg-surface px-4 py-1.5 text-callout text-muted">
          GitHub rejected the saved connection, so this was read without it.{" "}
          <button type="button" className="text-link underline underline-offset-2" onClick={() => void api.connectGitHub()}>
            Reconnect GitHub
          </button>
        </p>
      )}
      <LatestFileDialog key={viewing ?? "closed"} repoId={repoId} path={viewing} onClose={() => setViewing(null)} />
    </div>
  );
}
