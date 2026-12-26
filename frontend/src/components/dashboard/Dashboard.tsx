"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { Button, ErrorState, Modal, toast, useGlow } from "@/components/ui";
import { ConnectionError, NoRepositories } from "@/components/states";
import { errorDetails } from "@/lib/errors";
import { AddRepositoryModal, type AddRepoTab } from "@/components/repos/AddRepositoryModal";
import { TOUR_ADD_REPO } from "@/components/tour/Tour";
import * as api from "@/services/api";
import { greeting, timeAgo } from "@/lib/format";
import { homeHeadline } from "@/lib/headline";
import Link from "next/link";
import { isScanning } from "@/lib/queue";
import type { ActivityItem, DashboardStats, Repo } from "@/lib/types";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";
import { ActivityFeed } from "./ActivityFeed";
import { KpiStrip } from "./KpiStrip";
import { QueueTable, type QueueActions, type QueueRow } from "./QueueTable";

export function Dashboard() {
  useGlow(); // the calm backdrop glows belong behind this page
  const router = useRouter();
  const user = useApp((s) => s.user);
  const repos = useApp((s) => s.repos);
  const queue = useApp((s) => s.queue);
  const reposStatus = useApp((s) => s.reposStatus);
  const loadRepos = useApp((s) => s.loadRepos);
  const setActiveRepo = useApp((s) => s.setActiveRepo);

  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [activity, setActivity] = useState<ActivityItem[] | null>(null);
  const reposError = useApp((s) => s.reposError);
  const loadSession = useApp((s) => s.loadSession);
  const [modal, setModal] = useState<{ open: boolean; tab: AddRepoTab; session: number; url?: string }>({ open: false, tab: "github", session: 0 });

  const refresh = useCallback(() => {
    api.getDashboardStats().then(setStats);
    api.listActivity().then(setActivity);
  }, []);
  useEffect(refresh, [refresh]);

  const openAdd = (tab: AddRepoTab, url?: string) => setModal((m) => ({ open: true, tab, url, session: m.session + 1 }));
  // The guided tour opens and closes this dialog to point at its controls (TOUR_ADD_REPO events).
  useEffect(() => {
    const onTour = (e: Event) => {
      const { open, tab } = (e as CustomEvent<{ open: boolean; tab?: AddRepoTab }>).detail;
      setModal((m) => (open ? (m.open ? m : { open: true, tab: tab ?? "paste", url: undefined, session: m.session + 1 }) : { ...m, open: false }));
    };
    window.addEventListener(TOUR_ADD_REPO, onTour);
    return () => window.removeEventListener(TOUR_ADD_REPO, onTour);
  }, []);

  // Mock mode only: ?state=invalid-url opens Paste-Any-Repo with an organization URL (18f).
  useEffect(() => {
    if (api.mockState() !== "invalid-url") return;
    const t = setTimeout(() => setModal((m) => ({ open: true, tab: "paste", url: "github.com/northwind-labs", session: m.session + 1 })), 0);
    return () => clearTimeout(t);
  }, []);
  const openRepo = (repo: Repo) => {
    setActiveRepo(repo.id);
    // Live: the scan overview needs a finished code review; without one, open the code instead.
    const reviewed = !LIVE || api.reviewedJobs([repo], queue).length > 0;
    router.push(reviewed ? `/repo/${repo.id}` : "/workspace");
  };

  const rows = useMemo<QueueRow[]>(() => {
    const byId = new Map(repos.map((r) => [r.id, r]));
    return queue.flatMap((job) => {
      const repo = byId.get(job.repoId);
      return repo ? [{ job, repo }] : [];
    });
  }, [repos, queue]);

  // Live: KPIs and activity follow the queue as its WebSocket events arrive.
  const shownStats = useMemo(() => (LIVE ? (reposStatus === "ready" ? api.liveStats(repos, queue) : null) : stats), [repos, queue, reposStatus, stats]);
  const shownActivity = useMemo(
    () => (LIVE ? (reposStatus === "ready" ? api.liveActivity(repos, queue) : null) : activity),
    [repos, queue, reposStatus, activity],
  );

  const cancelJob = useApp((s) => s.cancelJob);
  const rescan = useApp((s) => s.rescan);
  const removeRepo = useApp((s) => s.removeRepo);
  const [removing, setRemoving] = useState<Repo | null>(null);
  const [removingBusy, setRemovingBusy] = useState(false);
  const attempt = async (action: () => Promise<void>, done: string, failed: string) => {
    try {
      await action();
      toast(done, { tone: "success" });
    } catch (e) {
      toast(failed, { tone: "error", description: e instanceof Error ? e.message : undefined });
    }
  };
  const actions: QueueActions = {
    cancel: (job) => void attempt(() => cancelJob(job.id), "Scan cancelled", "Couldn't cancel the scan"),
    rescan: (repo) => void attempt(() => rescan(repo.id), `Scan queued · ${repo.name}`, "Couldn't start a scan"),
    remove: setRemoving,
  };
  const confirmRemove = async () => {
    if (!removing) return;
    setRemovingBusy(true);
    await attempt(() => removeRepo(removing.id, removing.fullName), `Removed ${removing.fullName}`, "Couldn't remove the repository");
    setRemovingBusy(false);
    setRemoving(null);
    refresh();
  };

  const scanning = queue.filter(isScanning).length;
  // Live: only a scan whose code review actually ran counts as a "review".
  const lastDone = queue
    .filter((j) => (!LIVE || api.hasResults(j)) && j.status === "done" && j.finishedAt)
    .map((j) => j.finishedAt!)
    .sort()
    .at(-1);

  const firstName = user?.name.split(" ")[0] ?? "there";
  const loading = reposStatus !== "ready" && reposStatus !== "error";
  const empty = reposStatus === "ready" && repos.length === 0;
  // Home leads with what needs action, in one sentence from the same numbers as the counts below it.
  const headline = shownStats && reposStatus === "ready" && !empty ? homeHeadline(shownStats, scanning, Boolean(lastDone)) : null;
  const setPanel = useApp((s) => s.setPanel);

  return (
    <div className="flex min-h-full flex-col gap-7 px-4 py-6 sm:px-10 sm:py-8">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-2">
          <h1 className="text-large-title leading-tight font-semibold tracking-[-0.015em]">
            {greeting()}, {firstName}
          </h1>
          {headline && (
            <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-title-3">
              <span>{headline.text}</span>
              {headline.action && (
                <Link href="/workspace" onClick={() => setPanel("ai", true)} aria-label="Review findings" className="rounded-xs text-body font-medium text-link hover:underline">
                  Review
                </Link>
              )}
              {!LIVE && <span className="rounded-full border border-border px-2 py-0.5 text-caption text-muted">Sample data</span>}
            </p>
          )}
          {!empty && reposStatus === "ready" && (
            <p className="flex flex-wrap items-center gap-2 text-body leading-none text-muted" aria-live="polite">
              <span className={cn("size-1.5 rounded-full", scanning > 0 ? "bg-warning" : "bg-success")} aria-hidden />
              {scanning === 0 ? "No scans running" : `${scanning} ${scanning === 1 ? "scan" : "scans"} running`}
              {lastDone && (
                <>
                  <span className="text-border" aria-hidden>·</span>
                  <span>
                    last review completed <span className="font-mono text-callout">{timeAgo(lastDone).replace(" ago", "")}</span>
                    {timeAgo(lastDone) === "just now" ? "" : " ago"}
                  </span>
                </>
              )}
            </p>
          )}
        </div>
        {!empty && (
          <Button variant="primary" icon={Plus} onClick={() => openAdd("github")} data-tour="add-repo">
            Add repository
          </Button>
        )}
      </header>

      {reposStatus === "error" ? (
        reposError?.kind === "github-auth" ? (
          <section aria-labelledby="repos-sync" className="flex max-w-2xl flex-col gap-4">
            <div>
              <h2 id="repos-sync" className="text-title-2 font-semibold">
                Repositories
              </h2>
              <p className="text-body text-muted">Syncing from GitHub</p>
            </div>
            <ConnectionError
              error={reposError}
              onRetry={async () => {
                await loadRepos();
                refresh();
              }}
              onReconnect={async () => {
                await api.connectGitHub();
                await loadSession();
                await loadRepos();
                refresh();
                if (useApp.getState().reposStatus === "ready") toast("GitHub reconnected", { tone: "success" });
              }}
            />
          </section>
        ) : (
          <ErrorState
            title={reposError?.title ?? "Couldn't load your repositories"}
            description={reposError?.message ?? "Check your connection and try again."}
            details={reposError ? errorDetails(reposError) : undefined}
            onRetry={() => {
              loadRepos();
              refresh();
            }}
            className="rounded-md border border-border bg-surface"
          />
        )
      ) : empty ? (
        <NoRepositories onAdd={() => openAdd("github")} className="flex-1 rounded-md border border-dashed border-border-strong" />
      ) : (
        <>
          <KpiStrip stats={shownStats} />
          <div className="grid min-h-0 flex-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_300px]">
            <QueueTable rows={rows} loading={loading} source={api.workspaceName()} onOpen={openRepo} actions={actions} />
            <ActivityFeed items={shownActivity} />
          </div>
        </>
      )}

      <Modal
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={`Remove ${removing?.fullName ?? "repository"}?`}
        description="This deletes its cloned code, scan history and logs from CodeVision. Your repository on GitHub isn't touched, and you can add it again later."
        footer={
          <>
            <Button variant="ghost" onClick={() => setRemoving(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={removingBusy} onClick={confirmRemove}>
              Remove
            </Button>
          </>
        }
      />

      <AddRepositoryModal
        key={modal.session}
        open={modal.open}
        initialTab={modal.tab}
        initialUrl={modal.url}
        onClose={() => setModal((m) => ({ ...m, open: false }))}
        onAdded={refresh}
      />
    </div>
  );
}
