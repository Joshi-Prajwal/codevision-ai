"use client";

import { create } from "zustand";
import * as api from "@/services/api";
import type { AgentStatus, LogTone, SandboxSession, ScanJob, ScanLogLine, SessionChannel, SessionEvent } from "@/lib/types";
import { useApp } from "@/store/app";

// Plays the active repo's session (terminal, engine logs, agents) as a stream.
// Mock mode: a recorded sandbox session is revealed on a timer.
// Live mode: the latest scan job's real log lines arrive over /ws/scans/{id} — system lines in
// Terminal, review lines in Review Log, security lines in Security Log. A new job for the repo
// (re-scan) switches the stream over.

interface SessionState {
  session: SandboxSession | null;
  /** Number of events revealed so far (events are sorted by `at`). */
  revealed: number;
  /** Agent updates applied so far. */
  agentsRevealed: number;
  /** Session clock in whole seconds. */
  clockSec: number;
  /** Terminal events before this index were cleared by the user. */
  terminalFrom: number;
  status: "idle" | "loading" | "streaming" | "live";

  start: (repoId: string) => Promise<void>;
  clearTerminal: () => void;
}

let timer: ReturnType<typeof setInterval> | undefined;
let wanted: string | null = null;
let closeLive: (() => void) | null = null;
let unwatchQueue: (() => void) | null = null;

const CHANNEL: Record<ScanLogLine["source"], SessionChannel> = { system: "terminal", review: "review", security: "security" };
const TONE: Record<ScanLogLine["level"], LogTone> = { info: "text", warn: "warning", error: "error" };

const latestJob = (repoId: string): ScanJob | undefined => useApp.getState().queue.findLast((j) => j.repoId === repoId);

function toEvent(line: ScanLogLine, startedAt: number): SessionEvent {
  return {
    at: Math.max(0, new Date(line.ts).getTime() - startedAt),
    channel: CHANNEL[line.source],
    level: line.level === "info" ? "info" : "warn",
    spans: [{ text: line.message, tone: TONE[line.level] }],
  };
}

export const useSession = create<SessionState>()((set, get) => {
  /** Live mode: follow one job's log; re-follow when the repo gets a newer job. */
  const follow = (repoId: string, job: ScanJob) => {
    closeLive?.();
    clearInterval(timer);
    const startedAt = new Date(job.startedAt ?? job.queuedAt).getTime();
    const session: SandboxSession = {
      id: `job-${job.id.slice(0, 8)}`,
      repoId,
      shell: "scan log",
      cwd: "",
      clockStartSec: 0,
      startedAt: new Date(startedAt).toISOString(),
      events: [],
      agents: [],
      agentUpdates: [],
    };
    const seen = new Set<number>();
    let running = true;
    const tick = () => running && set({ clockSec: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) });
    set({ session, revealed: 0, agentsRevealed: 0, terminalFrom: 0, clockSec: 0, status: "streaming" });
    timer = setInterval(tick, 1000);
    closeLive = api.subscribeScan(job.id, (e) => {
      const current = get().session;
      if (current?.id !== session.id) return;
      if (e.type === "snapshot" || e.type === "log") {
        const lines = (e.type === "snapshot" ? e.logs : [e.log]).filter((l) => !seen.has(l.id));
        if (lines.length === 0) return;
        lines.forEach((l) => seen.add(l.id));
        const events = [...current.events, ...lines.map((l) => toEvent(l, startedAt))];
        set({ session: { ...current, events }, revealed: events.length });
      }
      const status = e.type === "snapshot" ? e.job?.status : e.type === "job" ? e.job.status : undefined;
      if (status === "done" || status === "failed" || status === "cancelled") {
        running = false;
        const finished = e.type === "job" ? e.job.finishedAt : e.type === "snapshot" ? e.job?.finishedAt : undefined;
        if (finished) set({ clockSec: Math.max(0, Math.floor((new Date(finished).getTime() - startedAt) / 1000)) });
      }
    });
  };

  return {
    session: null,
    revealed: 0,
    agentsRevealed: 0,
    clockSec: 0,
    terminalFrom: 0,
    status: "idle",

    start: async (repoId) => {
      if (LIVE) {
        if (wanted === repoId && get().session) return;
        wanted = repoId;
        unwatchQueue?.();
        const job = latestJob(repoId);
        if (job) follow(repoId, job);
        else {
          closeLive?.();
          clearInterval(timer);
          set({ session: null, revealed: 0, status: "idle" });
        }
        // Re-scan (or the first job arriving) switches the stream to the newest job.
        unwatchQueue = useApp.subscribe((s) => {
          if (wanted !== repoId) return;
          const next = s.queue.findLast((j) => j.repoId === repoId);
          if (next && get().session?.id !== `job-${next.id.slice(0, 8)}`) follow(repoId, next);
        });
        return;
      }
      if (get().session?.repoId === repoId || wanted === repoId) return;
      wanted = repoId;
      clearInterval(timer);
      set({ session: null, revealed: 0, agentsRevealed: 0, terminalFrom: 0, status: "loading" });
      let session: SandboxSession;
      try {
        session = await api.getSandboxSession(repoId);
      } catch {
        if (wanted === repoId) wanted = null;
        set({ status: "idle" });
        return;
      }
      if (wanted !== repoId) return; // the user switched repos meanwhile
      set({ session, clockSec: session.clockStartSec, status: "streaming" });
      const began = performance.now();
      const end = Math.max(session.events.at(-1)?.at ?? 0, session.agentUpdates.at(-1)?.at ?? 0);
      timer = setInterval(() => {
        const s = get();
        if (s.session !== session) return clearInterval(timer);
        const elapsed = performance.now() - began;
        const revealed = session.events.findIndex((e) => e.at > elapsed);
        const agentsRevealed = session.agentUpdates.findIndex((u) => u.at > elapsed);
        const next = {
          revealed: revealed < 0 ? session.events.length : revealed,
          agentsRevealed: agentsRevealed < 0 ? session.agentUpdates.length : agentsRevealed,
          clockSec: session.clockStartSec + Math.floor(Math.min(elapsed, end) / 1000),
        };
        // Only publish changes, so panels re-render per revealed line, not per tick.
        if (next.revealed !== s.revealed || next.agentsRevealed !== s.agentsRevealed || next.clockSec !== s.clockSec) set(next);
        if (elapsed >= end) {
          clearInterval(timer);
          set({ status: "live" });
        }
      }, 60);
    },

    clearTerminal: () => set((s) => ({ terminalFrom: s.revealed })),
  };
});

/** Current status/detail of each agent after the updates revealed so far. */
export function agentStates(session: SandboxSession, revealed: number) {
  const state = new Map<string, { status: AgentStatus; detail?: string }>(session.agents.map((a) => [a.id, { status: "waiting" }]));
  for (const u of session.agentUpdates.slice(0, revealed)) state.set(u.agentId, { status: u.status, detail: u.detail });
  return state;
}

export const formatClock = (sec: number) => `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
