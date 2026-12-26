"use client";

// The chat assistant (Beta): one session per repository, its conversation as turns built from the streamed events, the
// current plan, and the approval cards. Everything it shows comes from the service (live or sample): an event is only
// rendered as what the server said happened. The session survives a reload (its id is kept for the tab) and a lost stream:
// both rebuild the conversation from what the server stored.

import { create } from "zustand";
import * as api from "@/services/api";
import type {
  AssistantAction,
  AssistantApprovalMode,
  AssistantEffort,
  AssistantEvent,
  AssistantInfo,
  AssistantPlanStep,
  AssistantPrivacyMode,
  AssistantSession,
  AssistantStopState,
  AssistantTranscript,
  ChangeSet,
  ChangeSetOutcome,
} from "@/lib/types";

export type TurnItem =
  | { kind: "thought"; text: string }
  | { kind: "tool"; action: AssistantAction }
  | { kind: "approval"; action: AssistantAction; reason: string }
  | { kind: "message"; text: string }
  | { kind: "notice"; message: string }
  | { kind: "state"; state: AssistantStopState; message: string }
  | { kind: "error"; message: string }
  /** The stream was lost while the assistant was still working: its answer is stored when it finishes. */
  | { kind: "lost"; message: string }
  /** A one-shot fix's change set (its current state lives in `changeSets`). */
  | { kind: "changeset"; id: string };

export interface Turn {
  id: string;
  /** The developer's message; absent when the assistant carried on after an approval. */
  user?: string;
  at: string;
  items: TurnItem[];
}

interface RepoAssistant {
  session: AssistantSession | null;
  turns: Turn[];
  plan: AssistantPlanStep[] | null;
  busy: boolean;
  /** The server's latest "still working" note during a turn. */
  status: string | null;
  /** The answer as it streams in, until its final message arrives. */
  streaming: string | null;
  /** Set while the session is being started or restored. */
  starting: boolean;
  error: string | null;
  /** The one-shot fix's change sets, by id, as the server last reported them. */
  changeSets: Record<string, ChangeSet>;
  /** What the one-shot fix is doing right now (reading, planning, editing, checking). */
  progress: { phase: string; message: string } | null;
}

const EMPTY: RepoAssistant = { session: null, turns: [], plan: null, busy: false, status: null, streaming: null, starting: false, error: null, changeSets: {}, progress: null };
const KEY = (repoId: string) => `cv-assistant-session:${repoId}`;

function remember(repoId: string, sessionId: string | null) {
  try {
    if (sessionId) sessionStorage.setItem(KEY(repoId), sessionId);
    else sessionStorage.removeItem(KEY(repoId));
  } catch {}
}

function remembered(repoId: string): string | null {
  try {
    return sessionStorage.getItem(KEY(repoId));
  } catch {
    return null;
  }
}

interface AssistantState {
  view: "chat" | "assistant";
  info: AssistantInfo | null;
  infoError: string | null;
  byRepo: Record<string, RepoAssistant>;
  /** One controller per repository's running turn, so Stop can cut the stream. */
  controllers: Record<string, AbortController>;
  setView: (view: "chat" | "assistant") => void;
  loadInfo: () => Promise<void>;
  of: (repoId: string) => RepoAssistant;
  /** Pick up this tab's session for the repository (after a reload), else start a new one. */
  open: (repoId: string, opts?: { findingId?: string | null }) => Promise<void>;
  start: (repoId: string, opts?: { findingId?: string | null; mode?: AssistantPrivacyMode; effort?: AssistantEffort }) => Promise<void>;
  /** Open a conversation from History (a closed one opens again in Manual). */
  reopen: (repoId: string, sessionId: string) => Promise<void>;
  /** Rebuild the conversation from what the server stored (after a lost stream). */
  reload: (repoId: string) => Promise<void>;
  send: (repoId: string, text: string | null, context: { findingId?: string; path?: string }) => Promise<void>;
  decide: (repoId: string, actionId: string, decision: "approve" | "reject") => Promise<void>;
  setApproval: (repoId: string, mode: AssistantApprovalMode, confirmation: string | null, prCap?: number) => Promise<string | null>;
  stop: (repoId: string) => Promise<void>;
  /** Accept (true) or reject (false) hunks of a change set. */
  decideHunks: (repoId: string, setId: string, hunks: Record<string, boolean>) => Promise<string | null>;
  /** The one approval: one branch, one commit per finding, one pull request. */
  approveChangeSet: (repoId: string, setId: string) => Promise<ChangeSetOutcome>;
  /** Remove the change set's pull request (or open one revert pull request once merged). */
  undoChangeSet: (repoId: string, setId: string) => Promise<ChangeSetOutcome>;
}

const uid = () => `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

/** Replace an action everywhere it appears in the conversation (its status and result change as the server reports). */
function withAction(turns: Turn[], action: AssistantAction): Turn[] {
  return turns.map((t) => ({ ...t, items: t.items.map((i) => ((i.kind === "tool" || i.kind === "approval") && i.action.id === action.id ? { ...i, action } : i)) }));
}

/** The conversation as stored: each of the developer's messages starts a turn; tool calls and answers follow in time order. */
export function turnsFrom(t: AssistantTranscript): Turn[] {
  const entries = [
    ...t.messages.map((m) => ({ at: m.at, m })),
    ...t.actions.map((a) => ({ at: a.createdAt ?? "", a })),
  ].sort((x, y) => x.at.localeCompare(y.at));
  const turns: Turn[] = [];
  const current = (at: string) => turns[turns.length - 1] ?? (turns.push({ id: uid(), at, items: [] }), turns[0]);
  for (const e of entries) {
    if ("m" in e && e.m.role === "user") turns.push({ id: e.m.id, at: e.m.at, user: e.m.text, items: [] });
    else if ("m" in e) current(e.at).items.push({ kind: "message", text: e.m.text });
    else if ("a" in e) {
      current(e.at).items.push(e.a.approvalRequired ? { kind: "approval", action: e.a, reason: e.a.status === "proposed" ? "Waiting for your approval" : "" } : { kind: "tool", action: e.a });
      const setId = e.a.tool === "fix_findings" ? (e.a.result as { changeSetId?: string } | null)?.changeSetId : undefined;
      if (setId) current(e.at).items.push({ kind: "changeset", id: setId });
    }
  }
  return turns;
}

export const useAssistant = create<AssistantState>()((set, get) => {
  const patch = (repoId: string, change: Partial<RepoAssistant> | ((r: RepoAssistant) => Partial<RepoAssistant>)) =>
    set((s) => {
      const current = s.byRepo[repoId] ?? EMPTY;
      return { byRepo: { ...s.byRepo, [repoId]: { ...current, ...(typeof change === "function" ? change(current) : change) } } };
    });

  const apply = (repoId: string, turnId: string, e: AssistantEvent) =>
    patch(repoId, (r): Partial<RepoAssistant> => {
      const push = (item: TurnItem) => r.turns.map((t) => (t.id === turnId ? { ...t, items: [...t.items, item] } : t));
      switch (e.type) {
        case "status":
          return { status: e.message };
        case "thought":
          return { status: null, turns: push({ kind: "thought", text: e.text }) };
        case "plan":
          return { plan: e.plan.steps };
        case "tool_call": {
          const known = r.turns.some((t) => t.items.some((i) => (i.kind === "tool" || i.kind === "approval") && i.action.id === e.action.id));
          return { status: null, turns: known ? withAction(r.turns, e.action) : push({ kind: "tool", action: e.action }) };
        }
        case "tool_result":
          return { status: null, turns: withAction(r.turns, e.action) };
        case "approval_request":
          return { turns: push({ kind: "approval", action: e.action, reason: e.reason }) };
        case "message":
          return { status: null, streaming: null, turns: push({ kind: "message", text: e.text }) };
        case "delta":
          return { status: null, streaming: e.text };
        case "notice":
          return { turns: push({ kind: "notice", message: e.message }) };
        case "usage":
          return r.session ? { session: { ...r.session, tokensUsed: e.tokensUsed, tokenBudget: e.tokenBudget, prsOpened: e.prsOpened, prCap: e.prCap } } : {};
        case "state":
          return e.state === "waiting" ? { streaming: null } : { status: null, streaming: null, turns: push({ kind: "state", state: e.state, message: e.message }) };
        case "progress":
          return { progress: { phase: e.phase, message: e.message }, status: null };
        case "changeset": {
          const shown = r.turns.some((t) => t.items.some((i) => i.kind === "changeset" && i.id === e.changeSet.id));
          return { changeSets: { ...r.changeSets, [e.changeSet.id]: e.changeSet }, ...(shown ? {} : { turns: push({ kind: "changeset", id: e.changeSet.id }) }) };
        }
        case "done":
          return { status: null, streaming: null, progress: null, session: e.session };
      }
    });

  /** Read the stored conversation back. Returns the transcript, or null when the session can't be read. */
  const restore = async (repoId: string, sessionId: string): Promise<AssistantTranscript | null> => {
    try {
      const t = await api.getAssistantSession(sessionId);
      if (t.session.repoId !== repoId || t.session.status === "closed") return null;
      patch(repoId, { session: t.session, turns: turnsFrom(t), plan: t.plan?.steps ?? null, changeSets: Object.fromEntries((t.changeSets ?? []).map((c) => [c.id, c])) });
      return t;
    } catch {
      return null;
    }
  };

  return {
    view: "chat",
    info: null,
    infoError: null,
    byRepo: {},
    controllers: {},
    setView: (view) => set({ view }),
    loadInfo: async () => {
      try {
        set({ info: await api.getAssistantInfo(), infoError: null });
      } catch (e) {
        set({ infoError: e instanceof Error ? e.message : "The assistant couldn't be reached." });
      }
    },
    of: (repoId) => get().byRepo[repoId] ?? EMPTY,
    open: async (repoId, opts = {}) => {
      const id = remembered(repoId);
      patch(repoId, { starting: true, error: null });
      if (id && (await restore(repoId, id))) {
        patch(repoId, { starting: false });
        return;
      }
      await get().start(repoId, opts);
    },
    start: async (repoId, opts = {}) => {
      patch(repoId, { starting: true, error: null });
      try {
        const session = await api.startAssistantSession(repoId, opts);
        remember(repoId, session.id);
        patch(repoId, { session, turns: [], plan: null, status: null, starting: false, changeSets: {}, progress: null });
      } catch (e) {
        patch(repoId, { starting: false, error: e instanceof Error ? e.message : "The session couldn't start." });
      }
    },
    reopen: async (repoId, sessionId) => {
      if (get().of(repoId).busy) return;
      patch(repoId, { starting: true, error: null });
      try {
        const t = await api.reopenAssistantSession(sessionId);
        remember(repoId, t.session.id);
        patch(repoId, { session: t.session, turns: turnsFrom(t), plan: t.plan?.steps ?? null, changeSets: Object.fromEntries((t.changeSets ?? []).map((c) => [c.id, c])), starting: false, status: null, progress: null });
      } catch (e) {
        patch(repoId, { starting: false, error: e instanceof Error ? e.message : "That conversation couldn't be opened." });
      }
    },
    reload: async (repoId) => {
      const r = get().of(repoId);
      if (!r.session) return;
      const t = await restore(repoId, r.session.id);
      if (!t) patch(repoId, { error: "The saved conversation couldn't be read. Try again in a moment." });
      else if (t.session.status === "running")
        patch(repoId, (x) => ({ turns: [...x.turns, { id: uid(), at: new Date().toISOString(), items: [{ kind: "lost", message: "The assistant is still working on it. Its answer is saved when it finishes: reload again in a moment." }] }] }));
    },
    send: async (repoId, text, context) => {
      const r = get().of(repoId);
      if (!r.session || r.busy) return;
      const turnId = uid();
      const controller = new AbortController();
      set((s) => ({ controllers: { ...s.controllers, [repoId]: controller } }));
      patch(repoId, (x) => ({ busy: true, status: null, error: null, turns: [...x.turns, { id: turnId, at: new Date().toISOString(), items: [], ...(text !== null && { user: text }) }] }));
      try {
        await api.streamAssistantMessage(r.session.id, text, context, (e) => apply(repoId, turnId, e), controller.signal);
      } catch (e) {
        if (e instanceof api.AssistantStreamError) {
          // The stream is gone, not necessarily the turn: read back what the server stored.
          const t = await restore(repoId, r.session.id);
          const still = !t || t.session.status === "running";
          const message = still
            ? `${e.message} Reload the conversation in a moment to see it.`
            : "The connection dropped before the answer arrived. The saved conversation was reloaded.";
          patch(repoId, (x) => ({ turns: [...x.turns, { id: uid(), at: new Date().toISOString(), items: [{ kind: "lost", message }] }] }));
        } else {
          patch(repoId, (x) => ({ turns: x.turns.map((t) => (t.id === turnId ? { ...t, items: [...t.items, { kind: "error", message: e instanceof Error ? e.message : "The assistant couldn't answer." }] } : t)) }));
        }
      } finally {
        patch(repoId, { busy: false, status: null, progress: null });
        set((s) => {
          const rest = { ...s.controllers };
          delete rest[repoId];
          return { controllers: rest };
        });
      }
    },
    decide: async (repoId, actionId, decision) => {
      try {
        const { action, session } = await api.decideAssistantAction(actionId, decision);
        patch(repoId, (r) => ({ session, turns: withAction(r.turns, action) }));
        // After an approved step ran, the assistant carries on from its result (a rejected step ends the turn). An approved
        // one-shot fix runs in that next turn, so its progress streams.
        // Full auto may have queued several pull-request cards: carry on only once none is left waiting.
        const waiting = get().of(repoId).turns.some((t) => t.items.some((i) => i.kind === "approval" && i.action.status === "proposed"));
        if (decision === "approve" && !waiting && (action.status === "done" || (action.tool === "fix_findings" && action.status === "approved"))) await get().send(repoId, null, {});
      } catch (e) {
        patch(repoId, { error: e instanceof Error ? e.message : "That couldn't be done." });
      }
    },
    setApproval: async (repoId, mode, confirmation, prCap) => {
      const r = get().of(repoId);
      if (!r.session) return "No session.";
      try {
        const session = await api.setAssistantApprovalMode(r.session.id, mode, confirmation, prCap);
        patch(repoId, { session });
        return null;
      } catch (e) {
        return e instanceof Error ? e.message : "The approval mode couldn't be changed.";
      }
    },
    stop: async (repoId) => {
      const r = get().of(repoId);
      if (!r.session) return;
      get().controllers[repoId]?.abort();
      try {
        const { session } = await api.stopAssistant(r.session.id);
        patch(repoId, (x) => ({
          session,
          busy: false,
          status: null,
          turns: x.turns.map((t) => ({ ...t, items: t.items.map((i) => (i.kind === "approval" && i.action.status === "proposed" ? { ...i, action: { ...i.action, status: "rejected" as const } } : i)) })),
        }));
      } catch (e) {
        patch(repoId, { error: e instanceof Error ? e.message : "Stop couldn't reach the server." });
      }
    },
    decideHunks: async (repoId, setId, hunks) => {
      try {
        const cs = await api.decideChangeSet(setId, hunks);
        patch(repoId, (r) => ({ changeSets: { ...r.changeSets, [cs.id]: cs } }));
        return null;
      } catch (e) {
        return e instanceof Error ? e.message : "That change couldn't be saved.";
      }
    },
    approveChangeSet: async (repoId, setId) => {
      const outcome = await api.approveChangeSet(setId);
      patch(repoId, (r) => ({
        changeSets: { ...r.changeSets, [outcome.changeSet.id]: outcome.changeSet },
        ...(r.session && outcome.result === "pr_opened" && !outcome.alreadyOpened ? { session: { ...r.session, prsOpened: r.session.prsOpened + 1 } } : {}),
      }));
      return outcome;
    },
    undoChangeSet: async (repoId, setId) => {
      const outcome = await api.undoChangeSet(setId);
      patch(repoId, (r) => ({ changeSets: { ...r.changeSets, [outcome.changeSet.id]: outcome.changeSet } }));
      return outcome;
    },
  };
});
