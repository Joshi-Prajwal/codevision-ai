import * as api from "@/services/api";
import { useApp } from "@/store/app";
import { useSync } from "@/store/sync";
import type { HeadEvent } from "@/lib/types";

// Mock mode only (LIVE is a literal in a live build, so none of this exists there; scripts/live-bundle.mts looks for the name below).
// The e2e suite uses it to play what the live server and GitHub would do while a page is open.

type Change = { sha: string; edits?: { path: string; find: string; replace: string }[]; removes?: string[]; renames?: { from: string; to: string }[] };

declare global {
  interface Window {
    __cvMock?: {
      /** The sample server shows a new commit (its files changed) and tells the app a scan of it finished, as /ws/queue does. */
      serverMovesTo: (repoId: string, change: Change) => string;
      /** GitHub's branch moves on. The server's copy has not moved yet; the app hears it as a `head` event, as the watcher would push it. */
      advanceRemote: (repoId: string, change: Change, options?: { silent?: boolean }) => void;
      /** The network GitHub is reached over, and the event the watcher would push for it. */
      setNetwork: (repoId: string, state: HeadEvent["state"]) => void;
      /** A scan of the repository is running: the sample server will not move its copy until it ends. */
      setBusy: (busy: boolean) => void;
      /** The sample's simulated network time is zero: a test then measures the app's own work, not the sample's sleeps. */
      noLatency: (on: boolean) => void;
      /** How long the last move to a new commit took the app, from its start to the new commit applied, in ms (null: none yet). */
      appliedMs: (repoId: string) => number | null;
      /** What the app asked of the sample server (syncs, checks, bursts) and told it over the socket. */
      calls: () => { sync: number; check: number; burst: number; sent: object[] };
    };
  }
}

export function attachMockControl() {
  if (LIVE || typeof window === "undefined") return;
  const event = (repoId: string, over: Partial<HeadEvent>): HeadEvent => {
    const repo = useApp.getState().repos.find((r) => r.id === repoId);
    return { type: "head", repoId, branch: repo?.viewedBranch ?? repo?.defaultBranch ?? "main", remote: null, displayed: null, state: "ok", retryAt: null, changed: false, ...over };
  };
  window.__cvMock = {
    serverMovesTo: (repoId, change) => {
      const job = api.mockServerMovesTo(repoId, change);
      useApp.getState().trackJob(job);
      return job.commit;
    },
    advanceRemote: (repoId, change, options) => {
      api.mockAdvanceRemote(repoId, change);
      if (!options?.silent) useSync.getState().onHeadEvent(event(repoId, { remote: change.sha, changed: true }));
    },
    setNetwork: (repoId, state) => {
      api.mockSetNetwork(state);
      useSync.getState().onHeadEvent(event(repoId, { state, retryAt: state === "rate_limited" ? new Date(Date.now() + 5 * 60_000).toISOString() : null }));
    },
    setBusy: (busy) => api.mockSetBusy(busy),
    noLatency: (on) => api.mockNoLatency(on),
    appliedMs: (repoId) => useSync.getState().byRepo[repoId]?.appliedMs ?? null,
    calls: () => api.mockCalls(),
  };
}
